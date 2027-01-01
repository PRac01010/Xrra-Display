// Test only. A window that prints every event macOS delivers to it, one JSON object per line.
// Commands on stdin: "place x y w h", "focus text", "focus view", "text", "cursor", "clear".
#import <AppKit/AppKit.h>
#import <unistd.h>

static NSWindow *window;
static NSTextView *text;

static void Print(NSDictionary *message) {
  NSData *line = [NSJSONSerialization dataWithJSONObject:message options:0 error:nil];
  fwrite(line.bytes, 1, line.length, stdout);
  fputc('\n', stdout);
  fflush(stdout);
}

static BOOL IsMouse(NSEvent *event) {
  switch (event.type) {
  case NSEventTypeLeftMouseDown: case NSEventTypeLeftMouseUp: case NSEventTypeLeftMouseDragged:
  case NSEventTypeRightMouseDown: case NSEventTypeRightMouseUp: case NSEventTypeRightMouseDragged:
  case NSEventTypeOtherMouseDown: case NSEventTypeOtherMouseUp: case NSEventTypeOtherMouseDragged:
  case NSEventTypeMouseMoved: return YES;
  default: return NO;
  }
}

static NSDictionary *Describe(NSEvent *event) {
  NSMutableDictionary *out = [@{@"type" : @(event.type), @"flags" : @(event.modifierFlags)} mutableCopy];
  if (event.CGEvent) {
    CGPoint at = CGEventGetLocation(event.CGEvent);
    out[@"x"] = @(at.x);
    out[@"y"] = @(at.y);
  }
  if (IsMouse(event)) {
    out[@"button"] = @(event.buttonNumber);
    out[@"clicks"] = event.type == NSEventTypeMouseMoved ? @0 : @(event.clickCount);
    out[@"pressure"] = @(event.pressure);
    out[@"dx"] = @(event.deltaX);
    out[@"dy"] = @(event.deltaY);
    if (event.subtype == NSEventSubtypeTabletPoint) {
      out[@"tiltX"] = @(event.tilt.x);
      out[@"tiltY"] = @(event.tilt.y);
      out[@"device"] = @(event.deviceID);
      out[@"penButtons"] = @(event.buttonMask);
    }
  } else if (event.type == NSEventTypeTabletProximity) {
    out[@"entering"] = @(event.isEnteringProximity);
    out[@"pointer"] = @(event.pointingDeviceType);
    out[@"device"] = @(event.deviceID);
  } else if (event.type == NSEventTypeScrollWheel) {
    out[@"dx"] = @(event.scrollingDeltaX);
    out[@"dy"] = @(event.scrollingDeltaY);
    out[@"precise"] = @(event.hasPreciseScrollingDeltas);
  } else if (event.type == NSEventTypeMagnify) {
    out[@"magnification"] = @(event.magnification);
    out[@"phase"] = @(event.phase);
  } else if (event.type == NSEventTypeKeyDown || event.type == NSEventTypeKeyUp) {
    out[@"key"] = @(event.keyCode);
    out[@"chars"] = event.characters ?: @"";
    out[@"repeat"] = @(event.isARepeat);
  } else if (event.type == NSEventTypeFlagsChanged) {
    out[@"key"] = @(event.keyCode);
  } else if (event.type == NSEventTypeSystemDefined) {
    out[@"subtype"] = @(event.subtype);
    out[@"data1"] = @(event.data1);
  }
  return out;
}

@interface Sink : NSView
@end
@implementation Sink
- (BOOL)acceptsFirstResponder { return YES; }
- (BOOL)acceptsFirstMouse:(NSEvent *)event { (void)event; return YES; }
- (void)keyDown:(NSEvent *)event { (void)event; }
- (void)rightMouseDown:(NSEvent *)event { (void)event; }
@end

static void Obey(NSString *line) {
  NSArray<NSString *> *words = [line componentsSeparatedByString:@" "];
  if ([words[0] isEqualToString:@"place"] && words.count == 5) {
    // Given from the top left of the main screen; AppKit counts from its bottom left.
    double top = NSScreen.screens.firstObject.frame.size.height;
    NSRect frame = NSMakeRect(words[1].doubleValue, top - words[2].doubleValue - words[4].doubleValue,
                              words[3].doubleValue, words[4].doubleValue);
    [window setFrame:frame display:YES];
    [window makeKeyAndOrderFront:nil];
    [window orderFrontRegardless];
    [NSApp activateIgnoringOtherApps:YES];
  } else if ([line isEqualToString:@"focus text"]) {
    [window makeFirstResponder:text];
  } else if ([line isEqualToString:@"focus view"]) {
    [window makeFirstResponder:window.contentView];
  } else if ([line isEqualToString:@"clear"]) {
    text.string = @"";
  }
  CGEventRef now = CGEventCreate(NULL);
  CGPoint cursor = CGEventGetLocation(now);
  CFRelease(now);
  Print(@{
    @"did" : line,
    @"text" : text.string,
    @"cursor" : @[ @(cursor.x), @(cursor.y) ],
    @"key" : @(window.isKeyWindow),
    @"held" : @(CGEventSourceButtonState(kCGEventSourceStateHIDSystemState, kCGMouseButtonLeft)),
    @"scale" : @(window.backingScaleFactor),
    @"screens" : @(NSScreen.screens.count),
  });
}

int main(void) {
  @autoreleasepool {
    [NSApplication sharedApplication];
    [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
    window = [[NSWindow alloc] initWithContentRect:NSMakeRect(100, 100, 600, 400)
                                         styleMask:NSWindowStyleMaskTitled
                                           backing:NSBackingStoreBuffered
                                             defer:NO];
    window.releasedWhenClosed = NO;
    window.level = NSFloatingWindowLevel;
    window.acceptsMouseMovedEvents = YES;
    Sink *view = [[Sink alloc] initWithFrame:NSMakeRect(0, 0, 600, 400)];
    text = [[NSTextView alloc] initWithFrame:NSMakeRect(0, 0, 600, 100)];
    text.autoresizingMask = NSViewWidthSizable;
    // Long text would make it grow over the window, and a text field keeps the release of a button to itself.
    text.verticallyResizable = NO;
    text.automaticTextReplacementEnabled = NO;
    text.automaticQuoteSubstitutionEnabled = NO;
    text.automaticDashSubstitutionEnabled = NO;
    text.automaticSpellingCorrectionEnabled = NO;
    [view addSubview:text];
    window.contentView = view;
    [window makeKeyAndOrderFront:nil];
    [NSApp activateIgnoringOtherApps:YES];

    [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskAny
                                          handler:^NSEvent *(NSEvent *event) {
                                            Print(Describe(event));
                                            return event;
                                          }];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
      char *line = NULL;
      size_t size = 0;
      ssize_t n;
      while ((n = getline(&line, &size, stdin)) > 0) {
        NSString *command = [[[NSString alloc] initWithBytes:line length:(NSUInteger)n encoding:NSUTF8StringEncoding]
            stringByTrimmingCharactersInSet:NSCharacterSet.newlineCharacterSet];
        dispatch_async(dispatch_get_main_queue(), ^{
          Obey(command);
        });
      }
      _exit(0);
    });
    [NSApp run];
  }
  return 0;
}
