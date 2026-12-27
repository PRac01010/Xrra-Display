#import "helper.h"
#import <ApplicationServices/ApplicationServices.h>

void Emit(NSDictionary *message) {
  static NSLock *lock;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    lock = [NSLock new];
  });
  NSMutableData *line = [[NSJSONSerialization dataWithJSONObject:message options:0 error:nil] mutableCopy];
  [line appendBytes:"\n" length:1];
  [lock lock];
  const char *bytes = line.bytes;
  size_t left = line.length;
  while (left > 0) {
    ssize_t n = write(STDOUT_FILENO, bytes, left);
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) break;
    bytes += n;
    left -= (size_t)n;
  }
  [lock unlock];
}

void ReadMessages(dispatch_queue_t queue, void (^onMessage)(NSDictionary *), dispatch_block_t onEnd) {
  NSMutableData *pending = [NSMutableData data];
  dispatch_source_t source = dispatch_source_create(DISPATCH_SOURCE_TYPE_READ, STDIN_FILENO, 0, queue);
  dispatch_source_set_event_handler(source, ^{
    static char buffer[1 << 16];
    ssize_t n = read(STDIN_FILENO, buffer, sizeof buffer);
    if (n < 0 && (errno == EINTR || errno == EAGAIN)) return;
    if (n <= 0) {
      dispatch_source_cancel(source);
      onEnd();
      return;
    }
    [pending appendBytes:buffer length:(NSUInteger)n];
    NSUInteger start = 0;
    const char *bytes = pending.bytes;
    const char *newline;
    while ((newline = memchr(bytes + start, '\n', pending.length - start))) {
      NSUInteger end = (NSUInteger)(newline - bytes);
      @autoreleasepool {
        NSData *line = [pending subdataWithRange:NSMakeRange(start, end - start)];
        id message = [NSJSONSerialization JSONObjectWithData:line options:0 error:nil];
        if ([message isKindOfClass:NSDictionary.class]) onMessage(message);
      }
      start = end + 1;
    }
    [pending replaceBytesInRange:NSMakeRange(0, start) withBytes:NULL length:0];
  });
  dispatch_resume(source);
}

double Uptime(void) { return (double)clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / NSEC_PER_SEC; }

double Number(NSDictionary *message, NSString *field) {
  id value = message[field];
  return [value isKindOfClass:NSNumber.class] ? [value doubleValue] : 0;
}

BOOL Flag(NSDictionary *message, NSString *field) { return Number(message, field) != 0; }

NSString *String(NSDictionary *message, NSString *field) {
  id value = message[field];
  return [value isKindOfClass:NSString.class] ? value : nil;
}

static int Probe(void) {
  NSOperatingSystemVersion os = NSProcessInfo.processInfo.operatingSystemVersion;
  Emit(@{
    @"macos" : [NSString stringWithFormat:@"%ld.%ld.%ld", (long)os.majorVersion, (long)os.minorVersion,
                                          (long)os.patchVersion],
    @"missing" : MissingDisplayAPI() ?: NSNull.null,
    @"displays" : DescribeDisplays(),
  });
  return 0;
}

/// A fresh process sees permissions as they are now. The app itself may keep an old answer until restarted.
static int Permissions(BOOL requestScreen) {
  if (requestScreen) CGRequestScreenCaptureAccess();
  Emit(@{
    @"screen" : CGPreflightScreenCaptureAccess() ? @YES : @NO,
    @"input" : CGPreflightPostEventAccess() || AXIsProcessTrusted() ? @YES : @NO,
  });
  return 0;
}

int main(int argc, const char *argv[]) {
  signal(SIGPIPE, SIG_IGN);
  @autoreleasepool {
    NSString *role = argc > 1 ? @(argv[1]) : @"";
    if ([role isEqualToString:@"display"]) return RunDisplay();
    if ([role isEqualToString:@"input"]) return RunInput();
    if ([role isEqualToString:@"probe"]) return Probe();
    if ([role isEqualToString:@"permissions"]) return Permissions(argc > 2 && !strcmp(argv[2], "request-screen"));
  }
  fprintf(stderr, "usage: xrra-helper display | input | probe | permissions [request-screen]\n");
  return 64;
}
