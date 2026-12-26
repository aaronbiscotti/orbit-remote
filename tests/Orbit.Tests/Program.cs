using Orbit.Core;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;

var assertions = 0;
void Check(bool result, string message) { assertions++; if (!result) throw new Exception(message); }

if (OperatingSystem.IsWindows())
{
    var currentImage = Environment.ProcessPath!;
    Check(WindowsHostProcess.FindIds(currentImage).Contains(Environment.ProcessId), "The service must see the current process.");
    var wrongLocation = Path.Combine(Path.GetTempPath(), "orbit-process-scope-test", Path.GetFileName(currentImage));
    Check(WindowsHostProcess.FindIds(wrongLocation).Count == 0, "A process in a different folder must not suppress agent startup.");
}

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

    using var certificate = X509Certificate2.CreateFromPem(File.ReadAllText(certPath));
    using var api = new HttpClient(new HttpClientHandler
    {
        AllowAutoRedirect = false,
        UseProxy = false,
        ServerCertificateCustomValidationCallback = (_, peer, _, _) => certificate.Equals(peer)
    }) { BaseAddress = new Uri($"https://127.0.0.1:{server.AdminPort}/") };

    async Task<bool> Post(string path, object payload)
    {
        using var response = await api.PostAsJsonAsync(path, payload);
        response.EnsureSuccessStatusCode();
        return (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("status").GetBoolean();
    }

    const string password = "super-secret-orbit-pass";
    Check(await Post("api/password", new { newUsername = "orbit", newPassword = password }), "Initialize host login.");
    api.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Basic",
        Convert.ToBase64String(Encoding.UTF8.GetBytes("orbit:wrong-password")));
    using (var denied = await api.GetAsync("api/config"))
        Check(denied.StatusCode == HttpStatusCode.Unauthorized, "Wrong login must return HTTP 401.");
    api.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Basic",
        Convert.ToBase64String(Encoding.UTF8.GetBytes("orbit:" + password)));
    var status = await api.GetFromJsonAsync<JsonElement>("api/config");
    Check(!string.IsNullOrEmpty(status.GetProperty("privilege").GetString()), "The loopback API must report host privilege.");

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

        // Older Orbit versions still read api/pin separately during a rolling update.
        JsonElement requests;
        using (var wait = new CancellationTokenSource(TimeSpan.FromSeconds(5)))
        {
            do
            {
                var response = await api.GetFromJsonAsync<JsonElement>("api/pin", wait.Token);
                requests = response.GetProperty("pairings");
                if (requests.GetArrayLength() > 0) break;
                await Task.Delay(25, wait.Token);
            } while (true);
        }
        var pending = requests.EnumerateArray().Single();
        var pairing_id = pending.GetProperty("id").GetString();
        Check(pending.GetProperty("name").GetString() == "Aaron-MacBook", "The host must list the pending pairing.");

        var pendingStatus = await api.GetFromJsonAsync<JsonElement>("api/config");
        var pendingEntry = pendingStatus.GetProperty("pairings").EnumerateArray().Single();
        Check(pendingEntry.GetProperty("id").GetString() == pairing_id &&
            pendingEntry.GetProperty("name").GetString() == "Aaron-MacBook" &&
            pendingEntry.GetProperty("address").GetString() == "127.0.0.1" &&
            pendingEntry.EnumerateObject().Count() == 3,
            "Status must match the pending list and omit pairing secrets.");
        Check(pendingStatus.GetProperty("named_certs").GetArrayLength() == 0, "Pending clients are not paired yet.");

        Check(!await Post("api/pin", new { pairing_id, pin = "0000" }), "The host must reject a wrong PIN.");
        Check(await Post("api/pin", new { pairing_id, pin, name = "Approved Mac" }), "The correct PIN must pair the visible request.");
        Check(!await Post("api/pin", new { pairing_id, pin }), "A consumed request cannot overwrite the approved device name.");
        var (pairStatusDoc, _) = await TakeoverFraming.ReadFrameAsync(pairSsl, CancellationToken.None);
        Check(pairStatusDoc != null && pairStatusDoc.RootElement.GetProperty("paired").GetBoolean(), "Mac client must receive paired=true after PC approval.");
        pairStatusDoc!.Dispose();
    }

    var clientList = (await api.GetFromJsonAsync<JsonElement>("api/clients/list")).GetProperty("named_certs").EnumerateArray().Single();
    Check(clientList.GetProperty("uuid").GetString() == clientId, "Older clients must see the approved Mac.");

    var pairedStatus = await api.GetFromJsonAsync<JsonElement>("api/config");
    var pairedEntry = pairedStatus.GetProperty("named_certs").EnumerateArray().Single();
    Check(pairedEntry.GetProperty("uuid").GetString() == clientId &&
        pairedEntry.GetProperty("name").GetString() == "Approved Mac" &&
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

        // The second command must see the first command's directory even when submitted without waiting.
        await TakeoverFraming.WriteFrameAsync(sessionSsl, new
        {
            type = "exec_cmd",
            id = "test-cmd-1",
            shell = "powershell",
            command = $"Write-Output 'ORBIT_REMOTE_OS_OK'; Set-Location -LiteralPath '{tempConfigDir.Replace("'", "''")}'"
        }, null, writeLock, CancellationToken.None);

        await TakeoverFraming.WriteFrameAsync(sessionSsl, new
        {
            type = "exec_cmd",
            id = "test-cmd-2",
            shell = "cmd",
            command = "cd"
        }, null, writeLock, CancellationToken.None);

        var (cmdDoc, cmdBin) = await TakeoverFraming.ReadFrameAsync(sessionSsl, CancellationToken.None);
        Check(cmdDoc != null && cmdDoc.RootElement.GetProperty("type").GetString() == "exec_result" && cmdBin.Length == 0,
            "The first message after authentication must be the requested control response without desktop data.");
        Check(cmdDoc!.RootElement.GetProperty("stdout").GetString()?.Contains("ORBIT_REMOTE_OS_OK") == true,
            "Remote PowerShell execution must return stdout over the control channel.");
        cmdDoc.Dispose();
        using var second = (await TakeoverFraming.ReadFrameAsync(sessionSsl, CancellationToken.None)).Json;
        Check(second?.RootElement.GetProperty("id").GetString() == "test-cmd-2" &&
            string.Equals(second.RootElement.GetProperty("stdout").GetString()?.Trim(), tempConfigDir, StringComparison.OrdinalIgnoreCase),
            "CMD must run after PowerShell in its new working directory.");

        // Test Remote File Upload & Download over Takeover Session
        var remoteTestFile = Path.Combine(tempConfigDir, "uploaded-from-mac.txt");
        var uploadBytes = Encoding.UTF8.GetBytes("File transferred from Mac to Windows PC");
        await TakeoverFraming.WriteFrameAsync(sessionSsl, new { type = "fs_upload", path = remoteTestFile }, uploadBytes, writeLock, CancellationToken.None);

        var (upDoc, _) = await TakeoverFraming.ReadFrameAsync(sessionSsl, CancellationToken.None);
        Check(upDoc != null && upDoc.RootElement.GetProperty("ok").GetBoolean() && File.Exists(remoteTestFile), "Remote file upload must write file on PC.");
        upDoc!.Dispose();

        await TakeoverFraming.WriteFrameAsync(sessionSsl, new { type = "fs_list", path = tempConfigDir }, null, writeLock, CancellationToken.None);
        using var listing = (await TakeoverFraming.ReadFrameAsync(sessionSsl, CancellationToken.None)).Json;
        var file = listing!.RootElement.GetProperty("entries").EnumerateArray().Single(item => item.GetProperty("path").GetString() == remoteTestFile);
        Check(!file.GetProperty("isDir").GetBoolean() && file.GetProperty("size").GetInt64() == uploadBytes.Length,
            "The uploaded file must be visible with its exact byte size.");

        await TakeoverFraming.WriteFrameAsync(sessionSsl, new { type = "fs_upload", path = remoteTestFile }, Encoding.UTF8.GetBytes("replacement"), writeLock, CancellationToken.None);
        using var duplicate = (await TakeoverFraming.ReadFrameAsync(sessionSsl, CancellationToken.None)).Json;
        Check(duplicate?.RootElement.GetProperty("ok").GetBoolean() == false, "A second upload must refuse to overwrite the original.");

        await TakeoverFraming.WriteFrameAsync(sessionSsl, new { type = "fs_download", path = remoteTestFile }, null, writeLock, CancellationToken.None);
        var (downDoc, downBin) = await TakeoverFraming.ReadFrameAsync(sessionSsl, CancellationToken.None);
        Check(downDoc != null && downDoc.RootElement.GetProperty("ok").GetBoolean() && Encoding.UTF8.GetString(downBin) == "File transferred from Mac to Windows PC", "Remote file download must transfer exact file bytes to Mac.");
        downDoc!.Dispose();

        // Test Remote Process Manager Listing
        await TakeoverFraming.WriteFrameAsync(sessionSsl, new { type = "proc_list" }, null, writeLock, CancellationToken.None);
        var (procDoc, _) = await TakeoverFraming.ReadFrameAsync(sessionSsl, CancellationToken.None);
        Check(procDoc != null && procDoc.RootElement.GetProperty("processes").EnumerateArray()
            .Any(proc => proc.GetProperty("pid").GetInt32() == Environment.ProcessId), "Processes must include this running test process.");
        procDoc!.Dispose();
    }

    // Revoke paired Mac and verify removal
    Check(await Post("api/clients/unpair", new { uuid = clientId }), "The paired device must be removed.");
    var after = await api.GetFromJsonAsync<JsonElement>("api/config");
    Check(after.GetProperty("named_certs").GetArrayLength() == 0, "Revocation must update the status list.");
    var saved = JsonSerializer.Deserialize<JsonElement>(File.ReadAllText(Path.Combine(tempConfigDir, "sunshine_state.json")));
    Check(saved.GetProperty("clients").GetArrayLength() == 0, "Revocation must survive a host restart.");
}
finally
{
    try { Directory.Delete(tempConfigDir, recursive: true); } catch { }
}

// SSH key formatting and removal are exercised without touching Windows SSH.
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
