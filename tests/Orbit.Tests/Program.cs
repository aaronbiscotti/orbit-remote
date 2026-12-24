using Orbit.Core;
using System.Net;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;

var assertions = 0;
void Check(bool result, string message) { assertions++; if (!result) throw new Exception(message); }
async Task Reject(Func<Task> action) { try { await action(); } catch (Exception) { assertions++; return; } throw new Exception("Expected a rejected action."); }

// =============================================================================
// 1. Setup, authentication, pairing, revocation and host status
// =============================================================================
var fake = new FakeHandler();
using var api = new SunshineApi(fake, "owner", "private password");
fake.Body = "{\"status\":true}";
await api.CreateInitialLogin("owner", "private password");
Check(fake.LastUri!.EndsWith("api/password"), "Initial login uses wrong endpoint.");
using(var initial = JsonDocument.Parse(fake.PostBody!)) {
    Check(initial.RootElement.GetProperty("currentPassword").GetString() == "", "Must not claim existing credentials during initial setup.");
    Check(initial.RootElement.GetProperty("newPassword").GetString() == initial.RootElement.GetProperty("confirmNewPassword").GetString(), "Password confirmation mismatch.");
}
await Reject(() => api.CreateInitialLogin("owner", "short"));
await api.VerifyLogin();
Check(fake.LastUri == "https://127.0.0.1:47990/api/config", "Admin requests must remain on loopback.");
Check(fake.Authorization == "Basic " + Convert.ToBase64String(Encoding.UTF8.GetBytes("owner:private password")), "Missing authentication.");
fake.Status = HttpStatusCode.Unauthorized;
await Reject(api.VerifyLogin);
fake.Status = HttpStatusCode.OK;
fake.Body = "{\"pairings\":[{\"id\":\"0123456789abcdef0123456789abcdef\",\"name\":\"MacBook\",\"address\":\"100.64.1.2\"}]}";
var pending = await api.PendingPairs();
Check(pending.Count == 1 && pending[0].Name == "MacBook", "Pending pairing response incompatible.");
fake.Body = "{\"status\":true}";
await api.Pair(pending[0].Id, "1234", "MacBook");
using(var payload = JsonDocument.Parse(fake.PostBody!)) {
    Check(payload.RootElement.GetProperty("pairing_id").GetString() == pending[0].Id, "Pairing must select an explicit request.");
    Check(payload.RootElement.GetProperty("pin").GetString() == "1234", "Wrong PIN payload.");
}
var before = fake.Calls;
await Reject(() => api.Pair(pending[0].Id, "１２３４", "MacBook"));
Check(fake.Calls == before, "Malformed PIN sent to server.");
fake.Body = "{\"status\":false}";
await Reject(() => api.Pair(pending[0].Id, "9999", "MacBook"));
fake.Body = "{}";
await Reject(() => api.Revoke("device-id"));
fake.Body = "{\"status\":true,\"named_certs\":[{\"uuid\":\"device-id\",\"name\":\"MacBook\"}]}";
Check((await api.Clients()).Single().Id == "device-id", "Client list incompatible.");
fake.Body = "{\"status\":true}";
await api.Revoke("device-id");
Check(fake.LastUri!.EndsWith("api/clients/unpair") && fake.PostBody!.Contains("device-id"), "Wrong revocation request.");
Check(SetupProgress.CurrentStep(false, false) == 0 && SetupProgress.CurrentStep(false, true) == 0, "Firewall permission must not bypass PC login.");
Check(SetupProgress.CurrentStep(true, false) == 1, "Connection step must wait for verified firewall permission.");
Check(SetupProgress.CurrentStep(true, true) == 2, "An unlocked, permitted host should advance to Mac pairing.");
if (OperatingSystem.IsWindows()) {
    var currentImage = Environment.ProcessPath!;
    var processes = WindowsHostProcess.Find(currentImage);
    Check(processes.Any(p => p.Id == Environment.ProcessId && p.Elevated != null), "Limited-access process queries must identify the current process and its elevation.");
    var wrongLocation = Path.Combine(Path.GetTempPath(), "orbit-process-scope-test", Path.GetFileName(currentImage));
    Check(WindowsHostProcess.Find(wrongLocation).Count == 0, "Matching an executable name must not select a process from another location.");
    var scriptPath = Path.Combine(Path.GetTempPath(), "Orbit's control $(whoami)", "start-host-admin.ps1");
    var launch = AdministratorLaunch.ForScript(scriptPath);
    Check(launch.UseShellExecute && launch.Verb == "runas", "Administrator control must go through Windows consent.");
    Check(Path.IsPathFullyQualified(launch.FileName) && launch.FileName.StartsWith(Environment.GetFolderPath(Environment.SpecialFolder.System), StringComparison.OrdinalIgnoreCase), "Elevated helpers must use the system PowerShell executable.");
    var encoded = launch.Arguments.Split(' ').Last();
    var command = Encoding.Unicode.GetString(Convert.FromBase64String(encoded));
    Check(command.Contains("Orbit''s control $(whoami)") && command.StartsWith("& '") && command.EndsWith("'"), "Script paths must remain a single literal, including apostrophes and PowerShell expressions.");
}

// =============================================================================
// 2. Control channel and the monitor metadata consumed by Two Mac Spaces
// =============================================================================
void CheckMonitors(JsonElement message)
{
    var monitors = message.GetProperty("monitors");
    Check(monitors.GetArrayLength() > 0, "Clients need a display even when discovery falls back to the primary screen.");
    var index = 0;
    foreach (var display in monitors.EnumerateArray())
    {
        Check(display.GetProperty("Index").GetInt32() == index++, "Monitor indices must match the saved Windows display order.");
        Check(!string.IsNullOrEmpty(display.GetProperty("Name").GetString()), "A monitor needs a name.");
        Check(display.GetProperty("Width").GetInt32() > 0 && display.GetProperty("Height").GetInt32() > 0,
            "Monitor dimensions must be positive.");
        Check(display.GetProperty("Left").TryGetInt32(out _) && display.GetProperty("Top").TryGetInt32(out _),
            "Monitor offsets must be signed coordinates.");
        Check(display.GetProperty("Primary").ValueKind is JsonValueKind.True or JsonValueKind.False,
            "Two Mac Spaces requires a Boolean Primary field.");
    }
}

using (var messages = new MemoryStream())
using (var gate = new SemaphoreSlim(1, 1))
{
    await TakeoverFraming.WriteFrameAsync(messages, new { type = "first" }, null, gate, CancellationToken.None);
    await TakeoverFraming.WriteFrameAsync(messages, new { type = "later" }, null, gate, CancellationToken.None);
    messages.Position = 0;
    using var first = (await TakeoverFraming.ReadFrameAsync(messages, CancellationToken.None)).Json;
    using var later = (await TakeoverFraming.ReadFrameAsync(messages, CancellationToken.None)).Json;
    Check(first?.RootElement.GetProperty("type").GetString() == "first" &&
        later?.RootElement.GetProperty("type").GetString() == "later",
        "Reading the next message must not overwrite a control document still in use.");
}

var tempConfigDir = Path.Combine(Path.GetTempPath(), "orbit-takeover-e2e-" + Guid.NewGuid().ToString("N"));
try
{
    await using var server = new TakeoverServer(tempConfigDir, adminPort: 0, takeoverPort: 0);
    server.Start();

    var certPath = Path.Combine(tempConfigDir, "credentials", "cacert.pem");
    Check(File.Exists(certPath), "TakeoverServer must generate pinned TLS certificate.");

    using var liveApi = new SunshineApi("orbit", "super-secret-orbit-pass", certPath, server.AdminPort);
    await liveApi.CreateInitialLogin("orbit", "super-secret-orbit-pass");
    await liveApi.VerifyLogin();
    var status = await liveApi.GetStatus();
    Check(!string.IsNullOrEmpty(status.Privilege), "Loopback admin API must report host privilege status.");

    // Verify wrong credentials fail closed
    using var badApi = new SunshineApi("orbit", "wrong-password-12345", certPath, server.AdminPort);
    await Reject(badApi.VerifyLogin);

    // Simulate Mac Client pairing over TLS
    var clientId = Guid.NewGuid().ToString("N");
    var secretBytes = RandomNumberGenerator.GetBytes(32);
    var tokenHashHex = Convert.ToHexString(SHA256.HashData(secretBytes)).ToLowerInvariant();
    var pin = "4829";

    using (var pairTcp = new TcpClient())
    {
        await pairTcp.ConnectAsync(IPAddress.Loopback, server.TakeoverPort);
        using var pairSsl = new SslStream(pairTcp.GetStream(), false, (_, _, _, _) => true);
        await pairSsl.AuthenticateAsClientAsync("localhost");
        using var writeLock = new SemaphoreSlim(1, 1);

        var (helloDoc, _) = await TakeoverFraming.ReadFrameAsync(pairSsl, CancellationToken.None);
        Check(helloDoc != null && helloDoc.RootElement.GetProperty("type").GetString() == "hello", "Server must send hello frame upon TLS connect.");
        var certSha = helloDoc!.RootElement.GetProperty("certSha256").GetString()!;
        CheckMonitors(helloDoc.RootElement);
        helloDoc.Dispose();
        Check(certSha == server.CertificateSha256, "Hello frame must report exact server certificate SHA-256.");

        // Probe before pairing
        await TakeoverFraming.WriteFrameAsync(pairSsl, new { type = "probe", clientId, clientName = "Aaron-MacBook" }, null, writeLock, CancellationToken.None);
        var (probeDoc, _) = await TakeoverFraming.ReadFrameAsync(pairSsl, CancellationToken.None);
        Check(probeDoc != null && !probeDoc.RootElement.GetProperty("paired").GetBoolean(), "Unpaired Mac must receive paired=false on probe.");
        CheckMonitors(probeDoc!.RootElement);
        probeDoc.Dispose();

        // Send cryptographic pairing request
        var commitment = TakeoverFraming.ComputePairingCommitment(pin, certSha, clientId, tokenHashHex);
        await TakeoverFraming.WriteFrameAsync(pairSsl, new
        {
            type = "pair_request",
            clientId,
            clientName = "Aaron-MacBook",
            tokenHash = tokenHashHex,
            commitment
        }, null, writeLock, CancellationToken.None);

        // Wait briefly for server to register pending pairing
        IReadOnlyList<PairRequest> livePending = Array.Empty<PairRequest>();
        for (var i = 0; i < 20 && livePending.Count == 0; i++)
        {
            await Task.Delay(25);
            livePending = await liveApi.PendingPairs();
        }
        Check(livePending.Count == 1 && livePending[0].Name == "Aaron-MacBook", "Orbit Host must list pending Mac pairing request.");

        var pendingStatus = await liveApi.GetConfig();
        var pendingEntry = pendingStatus.GetProperty("pairings").EnumerateArray().Single();
        Check(pendingEntry.GetProperty("id").GetString() == livePending[0].Id &&
            pendingEntry.GetProperty("name").GetString() == livePending[0].Name &&
            pendingEntry.GetProperty("address").GetString() == livePending[0].Address &&
            pendingEntry.EnumerateObject().Count() == 3,
            "Status must match the pending list and omit pairing secrets.");
        Check(pendingStatus.GetProperty("named_certs").GetArrayLength() == 0, "Pending clients are not paired yet.");

        // Entering wrong PIN on PC must fail cryptographically
        await Reject(() => liveApi.Pair(livePending[0].Id, "0000", "Aaron-MacBook"));

        // Entering correct PIN on PC must succeed and notify Mac
        await liveApi.Pair(livePending[0].Id, pin, "Aaron-MacBook");
        var (pairStatusDoc, _) = await TakeoverFraming.ReadFrameAsync(pairSsl, CancellationToken.None);
        Check(pairStatusDoc != null && pairStatusDoc.RootElement.GetProperty("paired").GetBoolean(), "Mac client must receive paired=true after PC approval.");
        pairStatusDoc!.Dispose();
    }

    var pairedClients = await liveApi.Clients();
    Check(pairedClients.Count == 1 && pairedClients[0].Id == clientId, "Paired Mac must persist in host client list.");

    var pairedStatus = await liveApi.GetConfig();
    var pairedEntry = pairedStatus.GetProperty("named_certs").EnumerateArray().Single();
    Check(pairedEntry.GetProperty("uuid").GetString() == clientId &&
        pairedEntry.GetProperty("name").GetString() == pairedClients[0].Name &&
        pairedEntry.EnumerateObject().Count() == 2,
        "Status must expose only the paired client's ID and name.");
    Check(pairedStatus.GetProperty("pairings").GetArrayLength() == 0, "Approved requests must leave the pending list.");
    Check(pairedStatus.EnumerateObject().All(field => field.Name is "status" or "engine" or "takeoverPort"
        or "privilege" or "desktop" or "secureDesktop" or "activeSessions" or "pairings" or "named_certs"),
        "Status must not include host credentials.");

    // Connect authenticated OS Takeover session from paired Mac
    using (var sessionTcp = new TcpClient())
    {
        await sessionTcp.ConnectAsync(IPAddress.Loopback, server.TakeoverPort);
        using var sessionSsl = new SslStream(sessionTcp.GetStream(), false, (_, _, _, _) => true);
        await sessionSsl.AuthenticateAsClientAsync("localhost");
        using var writeLock = new SemaphoreSlim(1, 1);

        var (helloDoc, _) = await TakeoverFraming.ReadFrameAsync(sessionSsl, CancellationToken.None);
        var nonce = helloDoc!.RootElement.GetProperty("nonce").GetString()!;
        var certSha = helloDoc.RootElement.GetProperty("certSha256").GetString()!;
        helloDoc.Dispose();

        var proof = TakeoverFraming.ComputeAuthProof(tokenHashHex, nonce, certSha);
        await TakeoverFraming.WriteFrameAsync(sessionSsl, new
        {
            type = "auth",
            clientId,
            clientName = "Aaron-MacBook",
            proof,
            // Older clients may request a stream. This channel must stay control-only.
            stream = true,
            quality = "crisp",
            monitor = 0
        }, null, writeLock, CancellationToken.None);

        var (authDoc, _) = await TakeoverFraming.ReadFrameAsync(sessionSsl, CancellationToken.None);
        Check(authDoc != null && authDoc.RootElement.GetProperty("type").GetString() == "auth_ok", "Valid channel-bound HMAC proof must authenticate takeover session.");
        CheckMonitors(authDoc!.RootElement);
        Check(!string.IsNullOrWhiteSpace(authDoc.RootElement.GetProperty("desktop").GetString()) &&
            authDoc.RootElement.GetProperty("secureDesktop").ValueKind is JsonValueKind.True or JsonValueKind.False,
            "Desktop status must be available without streaming.");
        authDoc.Dispose();

        // Test Remote PowerShell Command Execution over Takeover Session
        await TakeoverFraming.WriteFrameAsync(sessionSsl, new
        {
            type = "exec_cmd",
            id = "test-cmd-1",
            shell = "powershell",
            command = "Write-Output 'ORBIT_REMOTE_OS_OK'"
        }, null, writeLock, CancellationToken.None);

        var (cmdDoc, cmdBin) = await TakeoverFraming.ReadFrameAsync(sessionSsl, CancellationToken.None);
        Check(cmdDoc != null && cmdDoc.RootElement.GetProperty("type").GetString() == "exec_result" && cmdBin.Length == 0,
            "The first message after authentication must be the requested control response without desktop data.");
        Check(cmdDoc!.RootElement.GetProperty("stdout").GetString()?.Contains("ORBIT_REMOTE_OS_OK") == true,
            "Remote PowerShell execution must return stdout over the control channel.");
        cmdDoc.Dispose();

        // Test Remote File Upload & Download over Takeover Session
        var remoteTestFile = Path.Combine(tempConfigDir, "uploaded-from-mac.txt");
        var uploadBytes = Encoding.UTF8.GetBytes("File transferred from Mac to Windows PC");
        await TakeoverFraming.WriteFrameAsync(sessionSsl, new { type = "fs_upload", path = remoteTestFile }, uploadBytes, writeLock, CancellationToken.None);

        var (upDoc, _) = await TakeoverFraming.ReadFrameAsync(sessionSsl, CancellationToken.None);
        Check(upDoc != null && upDoc.RootElement.GetProperty("ok").GetBoolean() && File.Exists(remoteTestFile), "Remote file upload must write file on PC.");
        upDoc!.Dispose();

        await TakeoverFraming.WriteFrameAsync(sessionSsl, new { type = "fs_download", path = remoteTestFile }, null, writeLock, CancellationToken.None);
        var (downDoc, downBin) = await TakeoverFraming.ReadFrameAsync(sessionSsl, CancellationToken.None);
        Check(downDoc != null && downDoc.RootElement.GetProperty("ok").GetBoolean() && Encoding.UTF8.GetString(downBin) == "File transferred from Mac to Windows PC", "Remote file download must transfer exact file bytes to Mac.");
        downDoc!.Dispose();

        // Test Remote Process Manager Listing
        await TakeoverFraming.WriteFrameAsync(sessionSsl, new { type = "proc_list" }, null, writeLock, CancellationToken.None);
        var (procDoc, _) = await TakeoverFraming.ReadFrameAsync(sessionSsl, CancellationToken.None);
        Check(procDoc != null && procDoc.RootElement.GetProperty("processes").GetArrayLength() > 0, "Remote Task Manager must list active Windows processes.");
        procDoc!.Dispose();
    }

    // Revoke paired Mac and verify removal
    await liveApi.Revoke(clientId);
    Check((await liveApi.Clients()).Count == 0, "Revoking paired Mac must remove it from authorized clients.");
}
finally
{
    try { Directory.Delete(tempConfigDir, recursive: true); } catch { }
}

// =============================================================================
// 3. SSH access for paired devices: add, replace, reject and remove keys
// =============================================================================
{
    var macKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJYyYYQrVmCXPutbo51rHlc9KAXzYkk5SWu29taQTNpb orbit-mac";
    var newerKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINewerKeyNewerKeyNewerKeyNewerKeyNewerKey12";
    var existing = new[] { "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAAAgQC7 someone-else" };
    var added = SshAccess.WithKey(existing, "abc123", macKey);
    Check(added.Count == 2 && added[1] == "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJYyYYQrVmCXPutbo51rHlc9KAXzYkk5SWu29taQTNpb orbit:abc123", "A paired device's key is stored once, tagged with its Orbit id.");
    var replaced = SshAccess.WithKey(added, "abc123", newerKey);
    Check(replaced.Count == 2 && replaced[1].Contains("NewerKey"), "A device's newer key replaces its older one.");
    Check(SshAccess.WithoutClient(replaced, "abc123").SequenceEqual(existing), "Unpairing removes only that device's key.");
    foreach (var bad in new[] { "command=\"calc\" ssh-ed25519 AAAA", "ssh-ed25519 AAAA\nssh-rsa BBBB", "not a key", "" })
    {
        try { SshAccess.WithKey(existing, "abc123", bad); Check(false, "A malformed SSH key was accepted."); }
        catch (ArgumentException) { assertions++; }
    }
    Console.WriteLine("PASS: SSH keys of paired devices are added, replaced, rejected when malformed, and removed on unpair.");
}

Console.WriteLine($"PASS: {assertions} setup, authentication, pairing, revocation, display metadata and remote administration assertions.");

if (args.Length == 2 && args[0] == "--probe-host") {
    using var live = new SunshineApi("orbit-invalid-test-user", "deliberately-invalid", args[1]);
    try { await live.VerifyLogin(); throw new Exception("Invalid credentials were accepted."); }
    catch (HttpRequestException error) when (error.StatusCode is HttpStatusCode.Unauthorized or HttpStatusCode.Found or HttpStatusCode.TemporaryRedirect) {
        Console.WriteLine("PASS: pinned TLS connects and live host denies an unauthenticated admin request.");
    }
    using var key = RSA.Create(2048);
    var certificateRequest = new CertificateRequest("CN=WrongHost", key, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
    using var wrongCertificate = certificateRequest.CreateSelfSigned(DateTimeOffset.UtcNow.AddMinutes(-1), DateTimeOffset.UtcNow.AddMinutes(10));
    var tempPath = Path.Combine(Path.GetTempPath(), "orbit-cert-test-" + Guid.NewGuid().ToString("N") + ".pem");
    try {
        File.WriteAllText(tempPath, wrongCertificate.ExportCertificatePem());
        using var wrongHost = new SunshineApi("orbit-invalid-test-user", "deliberately-invalid", tempPath);
        try { await wrongHost.VerifyLogin(); throw new Exception("Wrong host certificate was accepted."); }
        catch (HttpRequestException error) when (error.InnerException is AuthenticationException) {
            Console.WriteLine("PASS: live TLS pinning rejects a mismatched host certificate.");
        }
    } finally { File.Delete(tempPath); }
}

sealed class FakeHandler : HttpMessageHandler
{
    public string Body = "{}";
    public HttpStatusCode Status = HttpStatusCode.OK;
    public string? LastUri, Authorization, PostBody;
    public int Calls;
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        Calls++; LastUri = request.RequestUri!.AbsoluteUri; Authorization = request.Headers.Authorization?.ToString();
        PostBody = request.Content == null ? null : await request.Content.ReadAsStringAsync(cancellationToken);
        return new HttpResponseMessage(Status) { Content = new StringContent(Body, Encoding.UTF8, "application/json") };
    }
}
