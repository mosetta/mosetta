// Linux only. execv preserves the PID and workerd's inherited control descriptor.
#include <errno.h>
#include <limits.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/prctl.h>
#include <unistd.h>

int main(int argc, char **argv) {
  if (argc < 3) return 64;
  char *end;
  errno = 0;
  long expected = strtol(argv[1], &end, 10);
  // Node can be the init process of its own PID namespace.
  if (errno || *end || expected < 1 || expected > INT_MAX) return 64;

  if (prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0) < 0) {
    perror("PR_SET_PDEATHSIG");
    return 71;
  }
  // Close the race where the spawning thread died before prctl took effect.
  if (getppid() != (pid_t)expected) return 72;
  execv(argv[2], &argv[2]);
  perror("execv workerd");
  return 73;
}
