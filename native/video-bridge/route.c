// GPL-3.0-only. Verify the same address the Orbit manager authenticated.
// A UDP connect selects a local route without sending audio/video. The TCP
// check opens and closes Sunshine's RTSP socket without starting a session.
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/socket.h>
#include <unistd.h>

static int checkSocket(const struct addrinfo *addr, int type) {
    int fd = socket(addr->ai_family, type, 0);
    if (fd < 0) return errno;
    int result = 0;
    if (fcntl(fd, F_SETFL, O_NONBLOCK) < 0) {
        result = errno;
    } else if (connect(fd, addr->ai_addr, addr->ai_addrlen) < 0) {
        result = errno;
        if (result == EINPROGRESS) {
            struct pollfd event = { .fd = fd, .events = POLLOUT };
            int ready = poll(&event, 1, 1500);
            socklen_t len = sizeof(result);
            if (!ready) result = ETIMEDOUT;
            else if (ready < 0 || getsockopt(fd, SOL_SOCKET, SO_ERROR, &result, &len) < 0) result = errno;
        }
    }
    close(fd);
    return result;
}

int checkVideoRoute(const char *address, const char *port) {
    char *end;
    long n = strtol(port, &end, 10);
    if (*end || n < 1 || n > 65535) return 2;
    struct addrinfo hints = { .ai_family = AF_UNSPEC, .ai_socktype = SOCK_STREAM,
        .ai_flags = AI_NUMERICHOST | AI_NUMERICSERV };
    struct addrinfo *addr;
    if (getaddrinfo(address, port, &hints, &addr) != 0) return 2;
    int error = checkSocket(addr, SOCK_DGRAM);
    const char *step = "udp";
    if (!error) {
        step = "tcp";
        error = checkSocket(addr, SOCK_STREAM);
    }
    freeaddrinfo(addr);
    printf("{\"step\":\"%s\",\"code\":%d}\n", step, error);
    return 0;
}
