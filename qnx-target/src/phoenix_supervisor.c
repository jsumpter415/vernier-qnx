/*
 * VERNIER Layer 1 — Phoenix Self-Healing Supervisor (SCHED_FIFO Priority 45)
 *
 * Launches sentinel_resmgr via posix_spawn, monitors it with waitpid, and on
 * abnormal exit (e.g. _exit(99) from KILL PRIMARY):
 *   1. Stamps VERNIER:PHOENIX_RESPAWN into the QNX kernel trace via TraceEvent
 *   2. Respawns sentinel_resmgr immediately via posix_spawn
 *   3. Streams UDP JSON telemetry ({"layer":"phoenix","event":"respawn","respawn_ms":...})
 *      to the host Flight Recorder on port 48001.
 */

#include <arpa/inet.h>
#include <errno.h>
#include <pthread.h>
#include <signal.h>
#include <spawn.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#ifdef __QNX__
#include <sys/neutrino.h>
#include <sys/syspage.h>
#include <sys/trace.h>
#endif

#include "../include/vernier_proto.h"

extern char **environ;

static atomic_int             g_running   = 1;
static volatile sig_atomic_t  g_child_pid = -1;
static uint64_t               g_cycles_per_sec = 1000000000ULL;

static inline uint64_t now_cycles(void) {
#ifdef __QNX__
    return ClockCycles();
#else
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000000ULL + (uint64_t)ts.tv_nsec;
#endif
}

static inline double cycles_to_ms(uint64_t delta) {
    return ((double)delta * 1000.0) / (double)g_cycles_per_sec;
}

static void handle_signal(int sig) {
    (void)sig;
    atomic_store(&g_running, 0);
    if (g_child_pid > 0) {
        kill(g_child_pid, SIGTERM);
    }
}

static const char *resolve_sentinel_binary(const char *override_path) {
    if (override_path && override_path[0] != '\0') {
        return override_path;
    }
    if (access("./sentinel_resmgr", X_OK) == 0) {
        return "./sentinel_resmgr";
    }
    if (access("/tmp/sentinel_resmgr", X_OK) == 0) {
        return "/tmp/sentinel_resmgr";
    }
    return "./sentinel_resmgr";
}

static int spawn_sentinel(const char *bin_path, const char *host_ip, pid_t *out_pid) {
    char *child_argv[3];
    child_argv[0] = (char *)bin_path;
    child_argv[1] = (char *)host_ip;
    child_argv[2] = NULL;

    return posix_spawn(out_pid, bin_path, NULL, NULL, child_argv, environ);
}

int main(int argc, char **argv) {
    const char *host_ip       = (argc > 1) ? argv[1] : VERNIER_DEFAULT_HOST_IP;
    const char *sentinel_path = resolve_sentinel_binary((argc > 2) ? argv[2] : NULL);

    signal(SIGINT, handle_signal);
    signal(SIGTERM, handle_signal);

#ifdef __QNX__
    g_cycles_per_sec = SYSPAGE_ENTRY(qtime)->cycles_per_sec;
    struct sched_param sp = { .sched_priority = VERNIER_PHOENIX_PRIO };
    pthread_setschedparam(pthread_self(), SCHED_FIFO, &sp);
#endif

    int udp_sock = socket(AF_INET, SOCK_DGRAM, 0);
    struct sockaddr_in host_addr;
    memset(&host_addr, 0, sizeof(host_addr));
    host_addr.sin_family = AF_INET;
    host_addr.sin_port   = htons(VERNIER_TELEMETRY_PORT);
    inet_pton(AF_INET, host_ip, &host_addr.sin_addr);

    printf("[VERNIER-PHOENIX] Supervisor armed at SCHED_FIFO prio=%d (target=%s, host=%s:%d)\n",
           VERNIER_PHOENIX_PRIO, sentinel_path, host_ip, VERNIER_TELEMETRY_PORT);

    uint32_t respawn_count = 0;

    pid_t initial_pid = -1;
    int rc = spawn_sentinel(sentinel_path, host_ip, &initial_pid);
    if (rc != 0) {
        fprintf(stderr, "[VERNIER-PHOENIX] Initial posix_spawn(%s) failed: %s\n",
                sentinel_path, strerror(rc));
        if (udp_sock >= 0) close(udp_sock);
        return EXIT_FAILURE;
    }
    g_child_pid = (sig_atomic_t)initial_pid;

    printf("[VERNIER-PHOENIX] Launched sentinel_resmgr (pid=%d)\n", (int)g_child_pid);

    while (atomic_load(&g_running)) {
        int status = 0;
        pid_t current = (pid_t)g_child_pid;
        pid_t ended = waitpid(current, &status, 0);
        if (ended < 0) {
            if (errno == EINTR) continue;
            perror("[VERNIER-PHOENIX] waitpid");
            break;
        }
        g_child_pid = -1;

        if (!atomic_load(&g_running)) {
            break;
        }

        if (WIFEXITED(status) && WEXITSTATUS(status) == 0) {
            printf("[VERNIER-PHOENIX] sentinel_resmgr exited cleanly (code=0); stopping supervisor.\n");
            break;
        }

        int exit_code = WIFEXITED(status) ? WEXITSTATUS(status)
                      : (WIFSIGNALED(status) ? (128 + WTERMSIG(status)) : -1);

        uint64_t t_start = now_cycles();
        respawn_count++;

        pid_t new_pid = -1;
        while (atomic_load(&g_running)) {
            rc = spawn_sentinel(sentinel_path, host_ip, &new_pid);
            if (rc == 0) break;
            fprintf(stderr, "[VERNIER-PHOENIX] Respawn posix_spawn(%s) failed: %s (retrying)\n",
                    sentinel_path, strerror(rc));
            usleep(10000);
        }
        if (!atomic_load(&g_running) || new_pid <= 0) break;
        g_child_pid = (sig_atomic_t)new_pid;

#ifdef __QNX__
        /* Wait briefly until /dev/sentinel is re-attached so respawn_ms reflects
         * full primary availability, bounded at 250ms. */
        for (int tries = 0; tries < 1250; tries++) {
            if (access(VERNIER_DEVICE_PATH, F_OK) == 0) break;
            usleep(200);
        }
#endif

        double respawn_ms = cycles_to_ms(now_cycles() - t_start);

#ifdef __QNX__
        char ev[96];
        snprintf(ev, sizeof(ev), "VERNIER:PHOENIX_RESPAWN count=%u exit=%d ms=%.2f",
                 respawn_count, exit_code, respawn_ms);
        TraceEvent(_NTO_TRACE_INSERTUSRSTREVENT, 12, ev);
#endif

        if (udp_sock >= 0) {
            char telemetry[256];
            snprintf(telemetry, sizeof(telemetry),
                     "{\"layer\":\"phoenix\",\"event\":\"respawn\",\"respawn_ms\":%.2f,"
                     "\"respawn_count\":%u,\"exit_code\":%d,\"child_pid\":%d}\n",
                     respawn_ms, respawn_count, exit_code, (int)g_child_pid);
            sendto(udp_sock, telemetry, strlen(telemetry), 0,
                   (struct sockaddr *)&host_addr, sizeof(host_addr));
        }

        printf("[VERNIER-PHOENIX] Respawned sentinel_resmgr (pid=%d, prev_exit=%d, respawn_ms=%.2f, count=%u)\n",
               (int)g_child_pid, exit_code, respawn_ms, respawn_count);
    }

    if (udp_sock >= 0) close(udp_sock);
    return EXIT_SUCCESS;
}
