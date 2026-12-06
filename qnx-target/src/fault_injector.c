/*
 * VERNIER Layer 3 — QNX Target Fault-Injection & Diagnostics CLI
 * Sends VERNIER_MSG_INJECT_FAULT via MsgSend or queries DCMD_VERNIER_GET_STATS via devctl.
 * Usage: vernier-fault <cpu|prio|drift|kill|reset|stats> [on|off]
 */

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#ifdef __QNX__
#include <devctl.h>
#include <sys/iomsg.h>
#include <sys/neutrino.h>
#endif

#include "../include/vernier_proto.h"

int main(int argc, char **argv) {
    if (argc < 2) {
        fprintf(stderr, "Usage: %s <cpu|prio|drift|kill|reset|stats> [on|off]\n", argv[0]);
        return EXIT_FAILURE;
    }

    if (strcmp(argv[1], "stats") == 0) {
#ifdef __QNX__
        int fd = open(VERNIER_DEVICE_PATH, O_RDONLY);
        if (fd < 0) {
            perror("open(/dev/sentinel)");
            return EXIT_FAILURE;
        }
        vernier_stats_t stats;
        memset(&stats, 0, sizeof(stats));
        int rc = devctl(fd, DCMD_VERNIER_GET_STATS, &stats, sizeof(stats), NULL);
        close(fd);
        if (rc != EOK) {
            fprintf(stderr, "devctl(DCMD_VERNIER_GET_STATS) failed: %s\n", strerror(rc));
            return EXIT_FAILURE;
        }
        printf("[VERNIER-STATS] seq=%u handler_us=%.2f drift=%.5f priority=%u "
               "fault_mask=0x%02x reset_epoch=%u ring_head=%u ring_slots=%u\n",
               stats.seq, stats.last_handler_us, stats.last_drift,
               stats.active_priority, stats.fault_mask, stats.reset_epoch,
               stats.ring_head, stats.ring_slots);
#else
        printf("[VERNIER-STATS] Host dry-run: DCMD_VERNIER_GET_STATS on %s\n", VERNIER_DEVICE_PATH);
#endif
        return EXIT_SUCCESS;
    }

    vernier_fault_msg_t msg = {
        .type = VERNIER_MSG_INJECT_FAULT,
        .action = (argc > 2 && strcmp(argv[2], "off") == 0) ? 0u : 1u,
        .fault_mask = FAULT_NONE
    };

    if (strcmp(argv[1], "cpu") == 0)        msg.fault_mask = FAULT_CPU_STARVATION;
    else if (strcmp(argv[1], "prio") == 0)  msg.fault_mask = FAULT_PRIORITY_INVERSION;
    else if (strcmp(argv[1], "drift") == 0) msg.fault_mask = FAULT_COURSE_DRIFT;
    else if (strcmp(argv[1], "kill") == 0)  msg.fault_mask = FAULT_KILL_PRIMARY;
    else if (strcmp(argv[1], "reset") == 0) msg.action = 2u;
    else {
        fprintf(stderr, "Unknown fault: %s\n", argv[1]);
        return EXIT_FAILURE;
    }

#ifdef __QNX__
    int fd = open(VERNIER_DEVICE_PATH, O_RDWR);
    if (fd < 0) {
        perror("open(/dev/sentinel)");
        return EXIT_FAILURE;
    }
    io_msg_t hdr;
    hdr.i.type = _IO_MSG;
    hdr.i.combine_len = sizeof(hdr.i);
    hdr.i.mgrid = _IOMGR_PRIVATE_BASE;
    hdr.i.subtype = VERNIER_MSG_INJECT_FAULT;

    iov_t siov[2];
    SETIOV(&siov[0], &hdr, sizeof(hdr));
    SETIOV(&siov[1], &msg, sizeof(msg));

    if (MsgSendvs(fd, siov, 2, NULL, 0) != 0) {
        perror("MsgSendvs");
        close(fd);
        return EXIT_FAILURE;
    }
    close(fd);
    printf("[VERNIER-FAULT] Sent fault=%s action=%u to %s\n", argv[1], msg.action, VERNIER_DEVICE_PATH);
#else
    printf("[VERNIER-FAULT] Host dry-run: fault=%s action=%u\n", argv[1], msg.action);
#endif
    return EXIT_SUCCESS;
}
