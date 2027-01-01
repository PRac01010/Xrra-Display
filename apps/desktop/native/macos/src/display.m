#import "CGVirtualDisplay.h"
#import "helper.h"
#import <ApplicationServices/ApplicationServices.h>
#import <IOKit/pwr_mgt/IOPMLib.h>
#import <dlfcn.h>
#import <mach-o/dyld.h>
#import <objc/runtime.h>

// One process owns one monitor. macOS only reliably removes a virtual monitor whose mode was ever
// changed when the process that made it exits, so exiting is how this one removes its monitor.

typedef struct {
  unsigned width, height;     // points
  unsigned pxWidth, pxHeight; // pixels
  double hz;
} Mode;

static CGVirtualDisplay *monitor;
static CGDirectDisplayID monitorID;
static Mode wanted;
static double settledAt; // until then, macOS may still put back a size it remembers

NSString *MissingDisplayAPI(void) {
  NSArray<NSArray<NSString *> *> *needed = @[
    @[ @"CGVirtualDisplay", @"initWithDescriptor:", @"applySettings:", @"displayID" ],
    @[
      @"CGVirtualDisplayDescriptor", @"setQueue:", @"setName:", @"setVendorID:", @"setProductID:", @"setSerialNum:",
      @"setMaxPixelsWide:", @"setMaxPixelsHigh:", @"setSizeInMillimeters:", @"setRedPrimary:", @"setGreenPrimary:",
      @"setBluePrimary:", @"setWhitePoint:", @"setTerminationHandler:"
    ],
    @[ @"CGVirtualDisplaySettings", @"setModes:", @"setHiDPI:" ],
    @[ @"CGVirtualDisplayMode", @"initWithWidth:height:refreshRate:" ],
  ];
  for (NSArray<NSString *> *names in needed) {
    Class class = NSClassFromString(names[0]);
    if (!class) return names[0];
    for (NSUInteger i = 1; i < names.count; i++) {
      if (![class instancesRespondToSelector:NSSelectorFromString(names[i])])
        return [NSString stringWithFormat:@"%@ %@", names[0], names[i]];
    }
  }
  return nil;
}

static BOOL Contains(CGError (*list)(uint32_t, CGDirectDisplayID *, uint32_t *), CGDirectDisplayID display) {
  CGDirectDisplayID displays[64];
  uint32_t count = 0;
  if (list(64, displays, &count) != kCGErrorSuccess) return NO;
  for (uint32_t i = 0; i < count; i++) {
    if (displays[i] == display) return YES;
  }
  return NO;
}

static BOOL IsOnline(void) { return Contains(CGGetOnlineDisplayList, monitorID); }
static BOOL IsMirrored(void) { return CGDisplayIsInMirrorSet(monitorID) == 1; }
static BOOL IsExtended(void) { return Contains(CGGetActiveDisplayList, monitorID) && !IsMirrored(); }

NSArray<NSDictionary *> *DescribeDisplays(void) {
  CGDirectDisplayID displays[64];
  uint32_t count = 0;
  NSMutableArray *result = [NSMutableArray array];
  if (CGGetOnlineDisplayList(64, displays, &count) != kCGErrorSuccess) return result;
  for (uint32_t i = 0; i < count; i++) {
    CGDirectDisplayID display = displays[i];
    CGRect bounds = CGDisplayBounds(display);
    CGDisplayModeRef mode = CGDisplayCopyDisplayMode(display);
    [result addObject:@{
      @"id" : @(display),
      @"vendor" : @(CGDisplayVendorNumber(display)),
      @"product" : @(CGDisplayModelNumber(display)),
      @"serial" : @(CGDisplaySerialNumber(display)),
      @"main" : CGDisplayIsMain(display) ? @YES : @NO,
      @"active" : Contains(CGGetActiveDisplayList, display) ? @YES : @NO,
      @"mirrored" : CGDisplayIsInMirrorSet(display) == 1 ? @YES : @NO,
      @"x" : @(bounds.origin.x),
      @"y" : @(bounds.origin.y),
      @"w" : @(bounds.size.width),
      @"h" : @(bounds.size.height),
      @"pxW" : @(mode ? CGDisplayModeGetPixelWidth(mode) : 0),
      @"pxH" : @(mode ? CGDisplayModeGetPixelHeight(mode) : 0),
      @"hz" : @(mode ? CGDisplayModeGetRefreshRate(mode) : 0),
    }];
    CGDisplayModeRelease(mode);
  }
  return result;
}

/// Keeps the main run loop turning, which is how CoreGraphics learns about changes, until `done`.
static BOOL WaitFor(double seconds, BOOL (^done)(void)) {
  double end = Uptime() + seconds;
  while (!done()) {
    if (Uptime() > end) return NO;
    CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.02, false);
  }
  return YES;
}

static BOOL Configure(CGError (^change)(CGDisplayConfigRef config)) {
  CGDisplayConfigRef config;
  if (CGBeginDisplayConfiguration(&config) != kCGErrorSuccess) return NO;
  if (change(config) != kCGErrorSuccess) {
    CGCancelDisplayConfiguration(config);
    return NO;
  }
  return CGCompleteDisplayConfiguration(config, kCGConfigureForSession) == kCGErrorSuccess;
}

/// macOS 27 can register a monitor and leave it offline until the person answers a question.
/// These two private calls answer it. Both are optional: without them we wait for the person.
static void BringOnline(void) {
  CGError (*independent)(CGDisplayConfigRef, CGDirectDisplayID, uint32_t) =
      (CGError(*)(CGDisplayConfigRef, CGDirectDisplayID, uint32_t))dlsym(RTLD_DEFAULT,
                                                                       "SLSConfigureDisplayIndependentOutput");
  if (independent) {
    Configure(^CGError(CGDisplayConfigRef config) {
      return independent(config, monitorID, 0);
    });
    if (WaitFor(2, ^BOOL { return IsOnline(); })) return;
  }
  Class class = NSClassFromString(@"SLWindowMirroringManager");
  Method extend = class ? class_getInstanceMethod(class, NSSelectorFromString(@"extend:")) : NULL;
  if (!extend || strcmp(method_getTypeEncoding(extend), "B24@0:8@16")) return;
  if (![class respondsToSelector:NSSelectorFromString(@"shared")]) return;
  id manager = ((id(*)(id, SEL))[class methodForSelector:NSSelectorFromString(@"shared")])(
      class, NSSelectorFromString(@"shared"));
  if (manager) ((BOOL(*)(id, SEL, id))method_getImplementation(extend))(manager, method_getName(extend), @(monitorID));
}

/// Takes the monitor out of any mirror set, and gives the desktop back its main display if the
/// mirroring had made ours the main one.
static void Extend(void) {
  CGDirectDisplayID displays[64];
  uint32_t count = 0;
  if (CGGetOnlineDisplayList(64, displays, &count) != kCGErrorSuccess) return;
  const CGDirectDisplayID *online = displays;
  Configure(^CGError(CGDisplayConfigRef config) {
    CGError error = CGConfigureDisplayMirrorOfDisplay(config, monitorID, kCGNullDirectDisplay);
    for (uint32_t i = 0; i < count && error == kCGErrorSuccess; i++) {
      if (CGDisplayMirrorsDisplay(online[i]) == monitorID)
        error = CGConfigureDisplayMirrorOfDisplay(config, online[i], kCGNullDirectDisplay);
    }
    return error;
  });
  if (!WaitFor(3, ^BOOL { return IsExtended(); }) || CGMainDisplayID() != monitorID) return;

  CGDirectDisplayID main = kCGNullDirectDisplay;
  for (uint32_t i = 0; i < count; i++) {
    if (displays[i] != monitorID && (main == kCGNullDirectDisplay || CGDisplayIsBuiltin(displays[i])))
      main = displays[i];
  }
  if (main == kCGNullDirectDisplay) return;
  Configure(^CGError(CGDisplayConfigRef config) {
    CGError error = CGConfigureDisplayOrigin(config, main, 0, 0);
    if (error != kCGErrorSuccess) return error;
    return CGConfigureDisplayOrigin(config, monitorID, (int32_t)CGDisplayBounds(main).size.width, 0);
  });
}

static BOOL HasSize(CGDisplayModeRef mode) {
  return CGDisplayModeGetWidth(mode) == wanted.width && CGDisplayModeGetHeight(mode) == wanted.height &&
         CGDisplayModeGetPixelWidth(mode) == wanted.pxWidth && CGDisplayModeGetPixelHeight(mode) == wanted.pxHeight;
}

static BOOL ShowsWantedMode(void) {
  CGDisplayModeRef mode = CGDisplayCopyDisplayMode(monitorID);
  BOOL right = mode && HasSize(mode);
  CGDisplayModeRelease(mode);
  CGSize size = CGDisplayBounds(monitorID).size;
  return right && size.width == wanted.width && size.height == wanted.height;
}

/// This process can keep an old view of its own monitor for good, as on Intel Macs after a change of the
/// size. A new process sees what is true. Returns nil when that differs from what was wanted.
static NSDictionary *SeenAnew(void) {
  char own[4096];
  uint32_t size = sizeof own;
  if (_NSGetExecutablePath(own, &size) != 0) return nil;
  NSTask *task = [NSTask new];
  NSPipe *pipe = [NSPipe pipe];
  task.executableURL = [NSURL fileURLWithPath:@(own)];
  task.arguments = @[ @"probe" ];
  task.standardInput = NSFileHandle.fileHandleWithNullDevice;
  task.standardOutput = pipe;
  if (![task launchAndReturnError:nil]) return nil;
  NSData *output = [pipe.fileHandleForReading readDataToEndOfFile];
  id answer = output.length ? [NSJSONSerialization JSONObjectWithData:output options:0 error:nil] : nil;
  if (![answer isKindOfClass:NSDictionary.class]) return nil;
  for (NSDictionary *display in answer[@"displays"]) {
    if (Number(display, @"id") != monitorID) continue;
    BOOL right = Flag(display, @"active") && !Flag(display, @"mirrored") && Number(display, @"w") == wanted.width &&
                 Number(display, @"h") == wanted.height && Number(display, @"pxW") == wanted.pxWidth &&
                 Number(display, @"pxH") == wanted.pxHeight;
    return right ? display : nil;
  }
  return nil;
}

/// Offering a Retina mode is not enough: macOS may start the monitor at one pixel per point, or at
/// whatever size it remembers for it.
static void SelectWantedMode(void) {
  NSDictionary *options = @{(__bridge NSString *)kCGDisplayShowDuplicateLowResolutionModes : @YES};
  NSArray *modes = CFBridgingRelease(CGDisplayCopyAllDisplayModes(monitorID, (__bridge CFDictionaryRef)options));
  CGDisplayModeRef best = NULL;
  for (id candidate in modes) {
    CGDisplayModeRef mode = (__bridge CGDisplayModeRef)candidate;
    if (!HasSize(mode)) continue;
    if (!best || fabs(CGDisplayModeGetRefreshRate(mode) - wanted.hz) < fabs(CGDisplayModeGetRefreshRate(best) - wanted.hz))
      best = mode;
  }
  if (!best) return;
  CGDisplayModeRetain(best);
  Configure(^CGError(CGDisplayConfigRef config) {
    return CGConfigureDisplayWithDisplayMode(config, monitorID, best, NULL);
  });
  CGDisplayModeRelease(best);
}

static Mode ModeFrom(NSDictionary *message) {
  return (Mode){
      .width = (unsigned)Number(message, @"w"),
      .height = (unsigned)Number(message, @"h"),
      .pxWidth = (unsigned)Number(message, @"pxW"),
      .pxHeight = (unsigned)Number(message, @"pxH"),
      .hz = Number(message, @"hz"),
  };
}

static BOOL Apply(Mode mode) {
  wanted = mode;
  Class modeClass = NSClassFromString(@"CGVirtualDisplayMode");
  NSMutableArray *modes = [NSMutableArray array];
  for (NSNumber *hz in mode.hz > 60 ? @[ @(mode.hz), @60 ] : @[ @(mode.hz) ]) {
    id offered = [[modeClass alloc] initWithWidth:mode.width height:mode.height refreshRate:hz.doubleValue];
    if (offered) [modes addObject:offered];
  }
  CGVirtualDisplaySettings *settings = [[NSClassFromString(@"CGVirtualDisplaySettings") alloc] init];
  settings.hiDPI = mode.pxWidth > mode.width;
  settings.modes = modes;
  return [monitor applySettings:settings];
}

/// FNV-1a. The same device must look like the same monitor every time, so macOS keeps its place.
static unsigned SerialFor(NSString *key, unsigned identity) {
  uint32_t hash = 2166136261u;
  NSString *text = identity ? [NSString stringWithFormat:@"%@#%u", key, identity] : key;
  for (const char *c = text.UTF8String; *c; c++) hash = (hash ^ (uint8_t)*c) * 16777619u;
  return hash ?: 1;
}

static void KeepAwake(void) {
  static IOPMAssertionID awake, activity;
  IOPMAssertionDeclareUserActivity(CFSTR("Xrra Display connected a screen"), kIOPMUserActiveLocal, &activity);
  if (!awake)
    IOPMAssertionCreateWithName(kIOPMAssertionTypePreventUserIdleDisplaySleep, kIOPMAssertionLevelOn,
                                CFSTR("Xrra Display is showing a screen on another device"), &awake);
}

static NSDictionary *Failure(NSString *code) { return @{@"error" : code}; }

/// Waits until the monitor is a separate part of the desktop at the wanted size.
static NSDictionary *Settle(void) {
  BOOL mayAsk = NSProcessInfo.processInfo.operatingSystemVersion.majorVersion >= 27;
  if (!WaitFor(mayAsk ? 3 : 8, ^BOOL { return IsOnline(); })) {
    BringOnline();
    if (!WaitFor(mayAsk ? 20 : 2, ^BOOL { return IsOnline(); })) return Failure(@"offline");
  }
  // A just-registered monitor is briefly neither active nor mirrored.
  if (!WaitFor(2, ^BOOL { return IsExtended(); })) Extend();
  if (!WaitFor(3, ^BOOL { return IsExtended(); })) return Failure(@"mirrored");

  __block double retryAt = 0, askAt = Uptime() + 0.6;
  __block NSDictionary *seen = nil;
  BOOL right = WaitFor(8, ^BOOL {
    if (ShowsWantedMode()) return YES;
    if (Uptime() >= retryAt) {
      SelectWantedMode();
      retryAt = Uptime() + 0.25;
    }
    if (Uptime() >= askAt) {
      seen = SeenAnew();
      askAt = Uptime() + 0.6;
    }
    return seen != nil;
  });
  if (!right) return Failure(@"mode");
  settledAt = Uptime() + 10;
  CGRect bounds = CGDisplayBounds(monitorID);
  if (seen) bounds = CGRectMake(Number(seen, @"x"), Number(seen, @"y"), Number(seen, @"w"), Number(seen, @"h"));
  return @{
    @"display" : @(monitorID),
    @"x" : @(bounds.origin.x),
    @"y" : @(bounds.origin.y),
    @"w" : @(bounds.size.width),
    @"h" : @(bounds.size.height),
  };
}

static void OnReconfiguration(CGDirectDisplayID display, CGDisplayChangeSummaryFlags flags, void *info) {
  (void)display, (void)flags, (void)info;
  CFRunLoopStop(CFRunLoopGetMain());
}

static void Leave(NSString *reason) {
  Emit(@{@"gone" : reason});
  _exit(3);
}

static NSDictionary *Create(NSDictionary *message) {
  NSString *missing = MissingDisplayAPI();
  if (missing) return @{@"error" : @"unsupported", @"detail" : missing};
  if (monitor) return Failure(@"exists");
  Mode mode = ModeFrom(message);

  CGVirtualDisplayDescriptor *descriptor = [[NSClassFromString(@"CGVirtualDisplayDescriptor") alloc] init];
  descriptor.queue = dispatch_queue_create("dev.xrra.display", DISPATCH_QUEUE_SERIAL);
  descriptor.name = String(message, @"name") ?: @"Xrra Display";
  descriptor.vendorID = 0x5852;
  descriptor.productID = 0x4450;
  descriptor.serialNum = SerialFor(String(message, @"key") ?: @"", (unsigned)Number(message, @"identity"));
  // Fixed for the monitor's lifetime, so leave room to turn it and to pick another size later.
  unsigned longest = MAX(4096u, MAX(mode.pxWidth, mode.pxHeight));
  descriptor.maxPixelsWide = longest;
  descriptor.maxPixelsHigh = longest;
  // Reported measurements: under 160 cm2 macOS 26 may never bring it online, and under 166 mm wide
  // macOS 27 ignores the size and starts it at one pixel per point.
  const double width = 175;
  descriptor.sizeInMillimeters = CGSizeMake(width, MAX(96.0, width * mode.height / MAX(1u, mode.width)));
  descriptor.redPrimary = CGPointMake(0.64, 0.33);
  descriptor.greenPrimary = CGPointMake(0.30, 0.60);
  descriptor.bluePrimary = CGPointMake(0.15, 0.06);
  descriptor.whitePoint = CGPointMake(0.3127, 0.3290);
  descriptor.terminationHandler = ^(id a, id b) {
    (void)a, (void)b;
    Leave(@"macOS closed the monitor");
  };

  // No display question may be asked before this line: a process that did cannot read the new
  // monitor's modes.
  monitor = [[NSClassFromString(@"CGVirtualDisplay") alloc] initWithDescriptor:descriptor];
  monitorID = monitor.displayID;
  if (monitorID == kCGNullDirectDisplay || !Apply(mode)) return Failure(@"refused");
  CGDisplayRegisterReconfigurationCallback(OnReconfiguration, NULL);
  KeepAwake();
  return Settle();
}

static NSDictionary *Update(NSDictionary *message) {
  if (!monitor) return Failure(@"missing");
  if (!Apply(ModeFrom(message))) return Failure(@"refused");
  return Settle();
}

int RunDisplay(void) {
  NSMutableArray<NSDictionary *> *inbox = [NSMutableArray array];
  ReadMessages(
      dispatch_queue_create("dev.xrra.stdin", DISPATCH_QUEUE_SERIAL),
      ^(NSDictionary *message) {
        dispatch_async(dispatch_get_main_queue(), ^{
          [inbox addObject:message];
          CFRunLoopStop(CFRunLoopGetMain());
        });
      },
      ^{
        _exit(0);
      });

  // Messages are handled here rather than in a main queue block, because handling them waits on the
  // run loop, and a main queue block would hold up everything CoreGraphics sends to that queue.
  double offlineSince = 0;
  for (;;) {
    @autoreleasepool {
      BOOL watching = monitor && (Uptime() < settledAt || !IsOnline());
      if (!inbox.count) CFRunLoopRunInMode(kCFRunLoopDefaultMode, watching ? 0.5 : 60, true);
      if (inbox.count) {
        NSDictionary *message = inbox.firstObject;
        [inbox removeObjectAtIndex:0];
        NSString *op = String(message, @"op");
        NSDictionary *answer = [op isEqualToString:@"create"]   ? Create(message)
                               : [op isEqualToString:@"update"] ? Update(message)
                                                                : Failure(@"unknown");
        NSMutableDictionary *reply = [answer mutableCopy];
        reply[@"id"] = @(Number(message, @"id"));
        Emit(reply);
      }
      if (!monitor) continue;
      if (IsOnline()) {
        offlineSince = 0;
        if (Uptime() < settledAt) {
          if (IsMirrored()) Extend();
          if (IsExtended() && !ShowsWantedMode()) SelectWantedMode();
        }
      } else if (!offlineSince) {
        offlineSince = Uptime();
      } else if (Uptime() - offlineSince > 10) {
        Leave(@"the monitor went offline");
      }
    }
  }
}
