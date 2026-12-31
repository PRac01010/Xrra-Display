// Temporary: how a real Mac answers when a virtual monitor changes its size in place.
#include "../src/display.m"

void Emit(NSDictionary *message) { printf("emit %s\n", message.description.UTF8String); }
void ReadMessages(dispatch_queue_t q, void (^m)(NSDictionary *), dispatch_block_t e) { (void)q, (void)m, (void)e; }
double Uptime(void) { return (double)clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / NSEC_PER_SEC; }
double Number(NSDictionary *message, NSString *field) { return [message[field] doubleValue]; }
BOOL Flag(NSDictionary *message, NSString *field) { return [message[field] boolValue]; }
NSString *String(NSDictionary *message, NSString *field) { return message[field]; }

static double start;
static int changes;

static void Changed(CGDirectDisplayID display, CGDisplayChangeSummaryFlags flags, void *info) {
  (void)info;
  changes++;
  printf("  %6.2f   change of %u, flags %x\n", Uptime() - start, display, flags);
}

static NSString *Look(void) {
  CGDisplayModeRef mode = CGDisplayCopyDisplayMode(monitorID);
  CGRect b = CGDisplayBounds(monitorID);
  NSDictionary *options = @{(__bridge NSString *)kCGDisplayShowDuplicateLowResolutionModes : @YES};
  NSArray *modes = CFBridgingRelease(CGDisplayCopyAllDisplayModes(monitorID, (__bridge CFDictionaryRef)options));
  int fits = 0;
  NSMutableString *list = [NSMutableString string];
  for (id m in modes) {
    CGDisplayModeRef c = (__bridge CGDisplayModeRef)m;
    fits += HasSize(c);
    [list appendFormat:@" %zux%zu/%zux%zu", CGDisplayModeGetWidth(c), CGDisplayModeGetHeight(c),
                       CGDisplayModeGetPixelWidth(c), CGDisplayModeGetPixelHeight(c)];
  }
  NSString *out = [NSString
      stringWithFormat:@"online %d active %d bounds %.0fx%.0f mode %zux%zu/%zux%zu, %lu modes, %d fit:%@", IsOnline(),
                       IsExtended(), b.size.width, b.size.height, CGDisplayModeGetWidth(mode), CGDisplayModeGetHeight(mode),
                       CGDisplayModeGetPixelWidth(mode), CGDisplayModeGetPixelHeight(mode), (unsigned long)modes.count, fits,
                       list.length > 260 ? [list substringToIndex:260] : list];
  CGDisplayModeRelease(mode);
  return out;
}

static void Watch(double seconds, BOOL select) {
  NSString *last = @"";
  double end = Uptime() + seconds, selectAt = Uptime();
  while (Uptime() < end) {
    @autoreleasepool {
      NSString *now = Look();
      if (![now isEqualToString:last]) printf("  %6.2f %s\n", Uptime() - start, now.UTF8String);
      last = now;
      if (select && Uptime() >= selectAt && !ShowsWantedMode()) {
        SelectWantedMode();
        selectAt = Uptime() + 0.25;
      }
      CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.05, false);
    }
  }
  fflush(stdout);
}

static void Others(void) {
  fflush(stdout);
  system("./dist/xrra-helper probe | tr '{' '\\n' | grep 22610 | sed 's/^/         another process: /'");
}

static void Offer(NSArray<NSArray<NSNumber *> *> *sizes) {
  NSMutableArray *modes = [NSMutableArray array];
  for (NSArray<NSNumber *> *size in sizes)
    [modes addObject:[[NSClassFromString(@"CGVirtualDisplayMode") alloc] initWithWidth:size[0].unsignedIntValue
                                                                                height:size[1].unsignedIntValue
                                                                           refreshRate:60]];
  CGVirtualDisplaySettings *settings = [[NSClassFromString(@"CGVirtualDisplaySettings") alloc] init];
  settings.hiDPI = 1;
  settings.modes = modes;
  double at = Uptime();
  BOOL ok = [monitor applySettings:settings];
  printf("  %6.2f applySettings said %d after %.2f s\n", Uptime() - start, ok, Uptime() - at);
}

static void Want(unsigned w, unsigned h) { wanted = (Mode){.width = w, .height = h, .pxWidth = w * 2, .pxHeight = h * 2, .hz = 60}; }

static NSDictionary *Make(unsigned w, unsigned h, NSString *key) {
  NSDictionary *made = Create(@{@"key" : key, @"name" : @"Diag", @"w" : @(w), @"h" : @(h), @"pxW" : @(w * 2), @"pxH" : @(h * 2), @"hz" : @60});
  printf("  %6.2f %s\n", Uptime() - start, [made.description stringByReplacingOccurrencesOfString:@"\n" withString:@" "].UTF8String);
  return made;
}

int main(int argc, char **argv) {
  @autoreleasepool {
    setvbuf(stdout, NULL, _IOLBF, 0);
    start = Uptime();
    if (argc == 3) {
      unsigned w = (unsigned)atoi(argv[1]), h = (unsigned)atoi(argv[2]);
      printf("== fresh %ux%u\n", w, h);
      Make(w, h, [NSString stringWithFormat:@"diag%u", w * 10000 + h]);
      printf("  %6.2f %s\n", Uptime() - start, Look().UTF8String);
      _exit(0);
    }
    printf("== made for 1194x834\n");
    Make(1194, 834, @"diag");
    CGDisplayRegisterReconfigurationCallback(Changed, NULL);
    Watch(1, NO);

    printf("== a new size, only offered\n");
    Want(834, 1194);
    Offer(@[ @[ @834, @1194 ] ]);
    Watch(1.5, NO);
    Others();
    printf("== and selected\n");
    Watch(2, YES);
    Others();
    printf("== both ways round offered, the upright one wanted\n");
    Offer(@[ @[ @834, @1194 ], @[ @1194, @834 ] ]);
    Watch(1.5, YES);
    printf("== the other one selected\n");
    Want(1194, 834);
    Watch(2, YES);
    Others();
    printf("== and back\n");
    Want(834, 1194);
    Watch(2, YES);
    Others();
    printf("== another size, as when a phone takes over\n");
    Want(480, 1038);
    Offer(@[ @[ @480, @1038 ], @[ @1038, @480 ] ]);
    Watch(3, YES);
    Others();
    printf("%d changes seen\n", changes);
    _exit(0);
  }
}
