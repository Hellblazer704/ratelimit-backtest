/*
 * LD_PRELOAD library that makes a process read its clock from a file.
 *
 * The file named by FAKECLOCK_FILE holds one little-endian int64: the time in
 * milliseconds since the epoch. Wall and monotonic clocks both return it, so
 * the comparison runner decides at exactly which millisecond each request is
 * handled. CPU-time clocks are passed through.
 */
#define _GNU_SOURCE
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/mman.h>
#include <sys/syscall.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

static const volatile int64_t *clock_ms;

static void init(void)
{
    const char *path;
    void *mapped;
    int fd;

    if (clock_ms != NULL) {
        return;
    }
    path = getenv("FAKECLOCK_FILE");
    fd = path == NULL ? -1 : open(path, O_RDONLY | O_CLOEXEC);
    mapped = fd < 0 ? MAP_FAILED : mmap(NULL, sizeof(int64_t), PROT_READ, MAP_SHARED, fd, 0);
    if (mapped == MAP_FAILED) {
        static const char msg[] = "fakeclock: cannot map FAKECLOCK_FILE\n";
        (void) !write(2, msg, sizeof(msg) - 1);
        _exit(70);
    }
    close(fd);
    clock_ms = mapped;
}

int clock_gettime(clockid_t id, struct timespec *ts)
{
    int64_t ms;

    if (id == CLOCK_PROCESS_CPUTIME_ID || id == CLOCK_THREAD_CPUTIME_ID) {
        return (int) syscall(SYS_clock_gettime, id, ts);
    }
    init();
    ms = *clock_ms;
    ts->tv_sec = ms / 1000;
    ts->tv_nsec = (ms % 1000) * 1000000;
    return 0;
}

int gettimeofday(struct timeval *restrict tv, void *restrict tz)
{
    int64_t ms;

    (void) tz;
    init();
    ms = *clock_ms;
    tv->tv_sec = ms / 1000;
    tv->tv_usec = (ms % 1000) * 1000;
    return 0;
}

time_t time(time_t *out)
{
    time_t s;

    init();
    s = *clock_ms / 1000;
    if (out != NULL) {
        *out = s;
    }
    return s;
}
