#include <CoreServices/CoreServices.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

static void stopOnceReleased(FSEventStreamRef stream) {
  const char *holdFile = getenv("HOLD_FILE");
  FILE *hold = holdFile == NULL ? NULL : fopen(holdFile, "r");
  int seconds = 0;
  if (hold != NULL) {
    if (fscanf(hold, "%d", &seconds) != 1) seconds = 0;
    fclose(hold);
    unlink(holdFile);
  }
  sleep(seconds);
  FSEventStreamStop(stream);
}

__attribute__((used, section("__DATA,__interpose"))) static struct {
  const void *replacement;
  const void *original;
} heldStop = {(const void *)stopOnceReleased, (const void *)FSEventStreamStop};
