#import "helper.h"
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <IOKit/IOKitLib.h>
#import <IOKit/hidsystem/IOHIDLib.h>
#import <IOKit/hidsystem/IOHIDParameter.h>
#import <IOKit/hidsystem/IOLLEvent.h>
#import <IOKit/hidsystem/ev_keymap.h>
#import <IOKit/pwr_mgt/IOPMLib.h>
#import <mach/mach.h>

// Everything below runs on one serial queue, so nothing needs a lock.

/// Button bits as in input/types.ts.
enum { LEFT = 1, RIGHT = 2, MIDDLE = 4, BACK = 8, FORWARD = 16, BUTTONS = 5 };

typedef struct {
  double pressure, tiltX, tiltY;
  BOOL eraser, barrel;
} Pen;

static dispatch_queue_t queue;
static CGEventSourceRef source;

static CGPoint pointer;
static double pointerAt; // when we last moved it
static int held;         // button bits
static struct {
  double at;
  CGPoint where;
  int64_t clicks;
} presses[BUTTONS];
static int lastPressed;
static int64_t pressNumber;
static double doubleClickTime, repeatDelay, repeatInterval;

static BOOL keysDown[256];
static double modifiersAt; // when a modifier last changed
static dispatch_source_t repeatTimer;
static int repeatKey = -1;

static double restX, restY;
static dispatch_source_t zoomTimer;
static BOOL zooming;

static Pen pen;
static BOOL penNear, penPosting;
static int penButton;

static const int64_t PEN_DEVICE = 0x5852;

#pragma mark Modifiers

static CGEventFlags ModifierBits(int key) {
  switch (key) {
  case 54: return kCGEventFlagMaskCommand | NX_DEVICERCMDKEYMASK;
  case 55: return kCGEventFlagMaskCommand | NX_DEVICELCMDKEYMASK;
  case 56: return kCGEventFlagMaskShift | NX_DEVICELSHIFTKEYMASK;
  case 58: return kCGEventFlagMaskAlternate | NX_DEVICELALTKEYMASK;
  case 59: return kCGEventFlagMaskControl | NX_DEVICELCTLKEYMASK;
  case 60: return kCGEventFlagMaskShift | NX_DEVICERSHIFTKEYMASK;
  case 61: return kCGEventFlagMaskAlternate | NX_DEVICERALTKEYMASK;
  case 62: return kCGEventFlagMaskControl | NX_DEVICERCTLKEYMASK;
  default: return 0;
  }
}

/// Flags macOS puts on these keys itself; some shortcuts do not fire without them.
static CGEventFlags KeyBits(int key) {
  switch (key) {
  case 123: case 124: case 125: case 126: // arrows
    return kCGEventFlagMaskNumericPad | kCGEventFlagMaskSecondaryFn;
  case 65: case 67: case 69: case 71: case 75: case 76: case 78: case 81: case 82: case 83:
  case 84: case 85: case 86: case 87: case 88: case 89: case 91: case 92: // keypad
    return kCGEventFlagMaskNumericPad;
  case 114: case 115: case 116: case 117: case 119: case 121: // help, home, page up, delete, end, page down
  case 122: case 120: case 99: case 118: case 96: case 97: case 98: case 100: case 101: case 109: case 103:
  case 111: // F1 to F12
    return kCGEventFlagMaskSecondaryFn;
  default: return 0;
  }
}

static CGEventFlags Flags(void) {
  CGEventFlags system = CGEventSourceFlagsState(kCGEventSourceStateHIDSystemState);
  CGEventFlags flags = kCGEventFlagMaskNonCoalesced | (system & kCGEventFlagMaskAlphaShift);
  BOOL ours = NO;
  for (int key = 54; key <= 62; key++) {
    if (!keysDown[key]) continue;
    flags |= ModifierBits(key);
    ours = YES;
  }
  // Shift held on the computer's own keyboard while tapping the device counts too. Not right after
  // our own modifiers changed, because the system's view of those lags behind.
  if (!ours && Uptime() - modifiersAt > 0.2)
    flags |= system & (kCGEventFlagMaskCommand | kCGEventFlagMaskShift | kCGEventFlagMaskAlternate |
                       kCGEventFlagMaskControl | NX_DEVICELCMDKEYMASK | NX_DEVICERCMDKEYMASK | NX_DEVICELSHIFTKEYMASK |
                       NX_DEVICERSHIFTKEYMASK | NX_DEVICELALTKEYMASK | NX_DEVICERALTKEYMASK | NX_DEVICELCTLKEYMASK |
                       NX_DEVICERCTLKEYMASK);
  return flags;
}

static void Post(CGEventRef event, CGEventFlags flags) {
  if (!event) return;
  CGEventSetFlags(event, flags);
  CGEventPost(kCGHIDEventTap, event);
  CFRelease(event);
}

#pragma mark Pointer

/// Posted moves take effect a little later, so trust our own position while it is fresh and ask the
/// system otherwise: the person may have used the computer's own mouse.
static CGPoint Where(void) {
  if (Uptime() - pointerAt > 0.25) {
    CGEventRef now = CGEventCreate(NULL);
    if (now) {
      pointer = CGEventGetLocation(now);
      CFRelease(now);
    }
  }
  return pointer;
}

/// A release has to carry the number of its press, or windows may ignore it. Counting on from the system's own
/// count, a helper that takes over from a crashed one knows the number of what that left pressed.
static int64_t PressesSoFar(void) {
  int64_t count = 0;
  for (CGEventType type = 0; type <= kCGEventOtherMouseDown; type++)
    if (type == kCGEventLeftMouseDown || type == kCGEventRightMouseDown || type == kCGEventOtherMouseDown)
      count += CGEventSourceCounterForEventType(kCGEventSourceStateHIDSystemState, type);
  return count;
}

static void Mouse(CGEventType type, int button, CGPoint to, int64_t clicks) {
  CGPoint from = Where();
  CGMouseButton number = (CGMouseButton)(button ? __builtin_ctz((unsigned)button) : 0);
  CGEventRef event = CGEventCreateMouseEvent(source, type, to, number);
  if (!event) return;
  CGEventSetIntegerValueField(event, kCGMouseEventButtonNumber, number);
  CGEventSetIntegerValueField(event, kCGMouseEventClickState, clicks);
  CGEventSetIntegerValueField(event, kCGMouseEventNumber, pressNumber);
  CGEventSetIntegerValueField(event, kCGMouseEventDeltaX, lround(to.x - from.x));
  CGEventSetIntegerValueField(event, kCGMouseEventDeltaY, lround(to.y - from.y));
  CGEventSetDoubleValueField(event, kCGMouseEventPressure, held ? 1 : 0);
  if (penPosting) {
    CGEventSetIntegerValueField(event, kCGMouseEventSubtype, kCGEventMouseSubtypeTabletPoint);
    CGEventSetIntegerValueField(event, kCGTabletEventDeviceID, PEN_DEVICE);
    CGEventSetIntegerValueField(event, kCGTabletEventPointX, lround(to.x * 16));
    CGEventSetIntegerValueField(event, kCGTabletEventPointY, lround(to.y * 16));
    CGEventSetIntegerValueField(event, kCGTabletEventPointButtons, (penButton ? 1 : 0) | (pen.barrel ? 2 : 0));
    CGEventSetDoubleValueField(event, kCGMouseEventPressure, pen.pressure);
    CGEventSetDoubleValueField(event, kCGTabletEventPointPressure, pen.pressure);
    CGEventSetDoubleValueField(event, kCGTabletEventTiltX, pen.tiltX / 90);
    // Browsers count tilt towards the person as positive, macOS tilt away from them.
    CGEventSetDoubleValueField(event, kCGTabletEventTiltY, -pen.tiltY / 90);
  }
  pointer = to;
  pointerAt = Uptime();
  Post(event, Flags());
}

static void MoveTo(CGPoint to) {
  int button = held & -held; // the lowest bit: left before right before the others
  CGEventType type = button == 0       ? kCGEventMouseMoved
                     : button == LEFT  ? kCGEventLeftMouseDragged
                     : button == RIGHT ? kCGEventRightMouseDragged
                                       : kCGEventOtherMouseDragged;
  Mouse(type, button, to, button ? presses[__builtin_ctz((unsigned)button)].clicks : 0);
}

static void MoveBy(double dx, double dy) {
  CGPoint from = Where();
  CGPoint to = CGPointMake(from.x + dx, from.y + dy);
  CGDirectDisplayID display = kCGNullDirectDisplay;
  uint32_t count = 0;
  if (CGGetDisplaysWithPoint(to, 1, &display, &count) != kCGErrorSuccess || count == 0) {
    if (CGGetDisplaysWithPoint(from, 1, &display, &count) != kCGErrorSuccess || count == 0) display = CGMainDisplayID();
    CGRect area = CGDisplayBounds(display);
    const double inside = 1.0 / 128;
    to.x = fmin(fmax(to.x, CGRectGetMinX(area)), CGRectGetMaxX(area) - inside);
    to.y = fmin(fmax(to.y, CGRectGetMinY(area)), CGRectGetMaxY(area) - inside);
  }
  MoveTo(to);
}

/// Releasing something we never pressed still goes through: it may be left over from a helper that crashed.
static void Press(int button, BOOL down, CGPoint at) {
  if (button <= 0 || button >= 1 << BUTTONS || (button & (button - 1))) return;
  if (down && (held & button)) return;
  int index = __builtin_ctz((unsigned)button);
  if (down) {
    double now = Uptime();
    BOOL again = lastPressed == button && now - presses[index].at <= doubleClickTime &&
                 hypot(at.x - presses[index].where.x, at.y - presses[index].where.y) <= 8;
    presses[index].clicks = again ? presses[index].clicks + 1 : 1;
    presses[index].at = now;
    presses[index].where = at;
    lastPressed = button;
    // Presses just posted may not be counted yet.
    pressNumber = MAX(pressNumber, PressesSoFar()) + 1;
    held |= button;
  } else {
    held &= ~button;
  }
  CGEventType type = button == LEFT    ? (down ? kCGEventLeftMouseDown : kCGEventLeftMouseUp)
                     : button == RIGHT ? (down ? kCGEventRightMouseDown : kCGEventRightMouseUp)
                                       : (down ? kCGEventOtherMouseDown : kCGEventOtherMouseUp);
  Mouse(type, button, at, presses[index].clicks);
}

#pragma mark Wheel and zoom

static void Wheel(double dx, double dy) {
  restX += dx;
  restY += dy;
  int32_t x = (int32_t)trunc(restX), y = (int32_t)trunc(restY);
  restX -= x;
  restY -= y;
  if (!x && !y) return;
  // Positive wheel values move the content down and right, the opposite of a web page's. The
  // "natural scrolling" setting is applied to real devices before this point, not to posted events.
  CGEventRef event = CGEventCreateScrollWheelEvent(source, kCGScrollEventUnitPixel, 2, -y, -x);
  if (!event) return;
  CGEventSetIntegerValueField(event, kCGScrollWheelEventIsContinuous, 1);
  CGEventSetLocation(event, Where());
  Post(event, Flags());
}

/// The trackpad's pinch. Field numbers as published in WebKit's CoreGraphicsTestSPI.h.
static void Magnify(int phase, double amount) {
  CGEventRef event = CGEventCreate(source);
  if (!event) return;
  CGEventSetType(event, (CGEventType)29);
  CGEventSetIntegerValueField(event, (CGEventField)110, 8);
  CGEventSetIntegerValueField(event, (CGEventField)132, phase);
  CGEventSetDoubleValueField(event, (CGEventField)113, amount);
  CGEventSetLocation(event, Where());
  Post(event, Flags());
}

static void EndZoom(void) {
  if (!zooming) return;
  zooming = NO;
  Magnify(4, 0);
}

static void Zoom(double dy) {
  if (!zooming) Magnify(1, 0);
  zooming = YES;
  // The same scale browsers use when they turn a pinch into wheel events.
  Magnify(2, -dy / 100);
  dispatch_source_set_timer(zoomTimer, dispatch_time(DISPATCH_TIME_NOW, 150 * NSEC_PER_MSEC), DISPATCH_TIME_FOREVER,
                            10 * NSEC_PER_MSEC);
}

#pragma mark Keys

static void PostKey(int key, BOOL down, BOOL again) {
  CGEventRef event = CGEventCreateKeyboardEvent(source, (CGKeyCode)key, down);
  if (!event) return;
  if (ModifierBits(key)) CGEventSetType(event, kCGEventFlagsChanged);
  if (again) CGEventSetIntegerValueField(event, kCGKeyboardEventAutorepeat, 1);
  Post(event, Flags() | KeyBits(key));
}

static void ToggleCapsLock(void) {
  io_service_t service = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching(kIOHIDSystemClass));
  io_connect_t connection = IO_OBJECT_NULL;
  if (service && IOServiceOpen(service, mach_task_self(), kIOHIDParamConnectType, &connection) == KERN_SUCCESS) {
    bool on = false;
    if (IOHIDGetModifierLockState(connection, kIOHIDCapsLockState, &on) == KERN_SUCCESS)
      IOHIDSetModifierLockState(connection, kIOHIDCapsLockState, !on);
    IOServiceClose(connection);
  }
  if (service) IOObjectRelease(service);
}

/// Volume keys only work as the special events real keyboards send for them.
static BOOL PostVolumeKey(int key, BOOL down) {
  int special = key == 72 ? NX_KEYTYPE_SOUND_UP : key == 73 ? NX_KEYTYPE_SOUND_DOWN : key == 74 ? NX_KEYTYPE_MUTE : -1;
  if (special < 0) return NO;
  int state = down ? NX_KEYDOWN : NX_KEYUP;
  NSEvent *event = [NSEvent otherEventWithType:NSEventTypeSystemDefined
                                      location:NSZeroPoint
                                 modifierFlags:(NSEventModifierFlags)(state << 8)
                                     timestamp:0
                                  windowNumber:0
                                       context:nil
                                       subtype:NX_SUBTYPE_AUX_CONTROL_BUTTONS
                                         data1:(special << 16) | (state << 8)
                                         data2:-1];
  if (event.CGEvent) CGEventPost(kCGHIDEventTap, event.CGEvent);
  return YES;
}

static void StopRepeating(void) {
  repeatKey = -1;
  dispatch_source_set_timer(repeatTimer, DISPATCH_TIME_FOREVER, DISPATCH_TIME_FOREVER, 0);
}

static void Key(int key, BOOL down) {
  if (key < 0 || key > 255 || (down && keysDown[key])) return;
  keysDown[key] = down;
  if (key == 57) {
    if (down) ToggleCapsLock();
    return;
  }
  if (ModifierBits(key)) {
    modifiersAt = Uptime();
    PostKey(key, down, NO);
    return;
  }
  if (!PostVolumeKey(key, down)) PostKey(key, down, NO);
  // macOS repeats held keys only for real keyboards.
  if (down) {
    repeatKey = key;
    dispatch_source_set_timer(repeatTimer, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(repeatDelay * NSEC_PER_SEC)),
                              (uint64_t)(repeatInterval * NSEC_PER_SEC), NSEC_PER_MSEC);
  } else if (key == repeatKey) {
    StopRepeating();
  }
}

static void Tap(int key) {
  for (int down = 1; down >= 0; down--) {
    CGEventRef event = CGEventCreateKeyboardEvent(source, (CGKeyCode)key, down);
    Post(event, kCGEventFlagMaskNonCoalesced);
  }
}

/// One key press per visible character, which every app copes with. macOS cuts a press off at 20
/// UTF-16 units.
static void Text(NSString *text) {
  NSUInteger at = 0;
  while (at < text.length) {
    unichar first = [text characterAtIndex:at];
    if (first == '\n' || first == '\r' || first == '\t') {
      Tap(first == '\t' ? 48 : 36);
      at += first == '\r' && at + 1 < text.length && [text characterAtIndex:at + 1] == '\n' ? 2 : 1;
      continue;
    }
    NSRange range = [text rangeOfComposedCharacterSequenceAtIndex:at];
    NSUInteger length = NSMaxRange(range) - at;
    if (length > 20) length = CFStringIsSurrogateHighCharacter([text characterAtIndex:at + 19]) ? 19 : 20;
    unichar units[20];
    [text getCharacters:units range:NSMakeRange(at, length)];
    for (int down = 1; down >= 0; down--) {
      // Apps that ignore the text see a space, the least harmful key.
      CGEventRef event = CGEventCreateKeyboardEvent(source, 49, down);
      if (event) CGEventKeyboardSetUnicodeString(event, length, units);
      Post(event, kCGEventFlagMaskNonCoalesced);
    }
    at += length;
  }
}

#pragma mark Pen

static void Proximity(BOOL near) {
  penNear = near;
  CGEventRef event = CGEventCreate(source);
  if (!event) return;
  CGEventSetType(event, kCGEventTabletProximity);
  CGEventSetIntegerValueField(event, kCGTabletProximityEventVendorID, 0x5852);
  CGEventSetIntegerValueField(event, kCGTabletProximityEventTabletID, 1);
  CGEventSetIntegerValueField(event, kCGTabletProximityEventPointerID, pen.eraser ? 2 : 1);
  CGEventSetIntegerValueField(event, kCGTabletProximityEventDeviceID, PEN_DEVICE);
  CGEventSetIntegerValueField(event, kCGTabletProximityEventSystemTabletID, 0);
  CGEventSetIntegerValueField(event, kCGTabletProximityEventVendorPointerType, pen.eraser ? 0x080A : 0x0802);
  CGEventSetIntegerValueField(event, kCGTabletProximityEventVendorPointerSerialNumber, 1);
  CGEventSetIntegerValueField(event, kCGTabletProximityEventVendorUniqueID, PEN_DEVICE);
  CGEventSetIntegerValueField(event, kCGTabletProximityEventCapabilityMask,
                              NX_TABLET_CAPABILITY_DEVICEIDMASK | NX_TABLET_CAPABILITY_ABSXMASK |
                                  NX_TABLET_CAPABILITY_ABSYMASK | NX_TABLET_CAPABILITY_BUTTONSMASK |
                                  NX_TABLET_CAPABILITY_TILTXMASK | NX_TABLET_CAPABILITY_TILTYMASK |
                                  NX_TABLET_CAPABILITY_PRESSUREMASK);
  CGEventSetIntegerValueField(event, kCGTabletProximityEventPointerType,
                              pen.eraser ? NX_TABLET_POINTER_ERASER : NX_TABLET_POINTER_PEN);
  CGEventSetIntegerValueField(event, kCGTabletProximityEventEnterProximity, near);
  Post(event, Flags());
}

static void LeavePen(void) {
  if (!penNear) return;
  if (penButton) {
    int button = penButton;
    penButton = 0;
    pen.pressure = 0;
    penPosting = YES;
    Press(button, NO, Where());
    penPosting = NO;
  }
  Proximity(NO);
}

static void MovePen(CGPoint to, BOOL down, Pen now) {
  if (penNear && now.eraser != pen.eraser) LeavePen();
  pen = now;
  if (!penNear) Proximity(YES);
  penPosting = YES;
  if (down && !penButton) {
    // The side button makes a stroke a right click, as pen drivers do.
    penButton = pen.barrel ? RIGHT : LEFT;
    Press(penButton, YES, to);
  } else if (!down && penButton) {
    int button = penButton;
    penButton = 0;
    Press(button, NO, to);
  } else {
    MoveTo(to);
  }
  penPosting = NO;
}

#pragma mark Process

/// Wakes a sleeping screen and holds off the screen saver, as real input does.
static void DeclareActivity(void) {
  static double last = -60;
  if (Uptime() - last < 1) return;
  last = Uptime();
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
    static IOPMAssertionID activity;
    static dispatch_once_t once;
    static NSLock *lock;
    dispatch_once(&once, ^{
      lock = [NSLock new];
    });
    [lock lock];
    IOPMAssertionDeclareUserActivity(CFSTR("Input from a connected device"), kIOPMUserActiveLocal, &activity);
    [lock unlock];
  });
}

static void ReleaseAll(void) {
  LeavePen();
  for (int button = LEFT; button <= FORWARD; button <<= 1) {
    if (held & button) Press(button, NO, Where());
  }
  for (int key = 0; key < 256; key++) {
    if (keysDown[key]) Key(key, NO);
  }
  EndZoom();
}

static void Perform(NSDictionary *message) {
  NSString *op = String(message, @"op");
  CGPoint at = CGPointMake(Number(message, @"x"), Number(message, @"y"));
  if ([op isEqualToString:@"move"]) MoveTo(at);
  else if ([op isEqualToString:@"by"]) MoveBy(at.x, at.y);
  else if ([op isEqualToString:@"button"]) Press((int)Number(message, @"button"), Flag(message, @"down"), Where());
  else if ([op isEqualToString:@"wheel"]) Wheel(at.x, at.y);
  else if ([op isEqualToString:@"zoom"]) Zoom(at.y);
  else if ([op isEqualToString:@"key"]) Key((int)Number(message, @"key"), Flag(message, @"down"));
  else if ([op isEqualToString:@"text"]) Text(String(message, @"text") ?: @"");
  else if ([op isEqualToString:@"pen"])
    MovePen(at, Flag(message, @"down"),
            (Pen){
                .pressure = Number(message, @"pressure"),
                .tiltX = Number(message, @"tiltX"),
                .tiltY = Number(message, @"tiltY"),
                .eraser = Flag(message, @"eraser"),
                .barrel = Flag(message, @"barrel"),
            });
  else if ([op isEqualToString:@"penOut"]) LeavePen();
  else if ([op isEqualToString:@"request"]) {
    dispatch_async(dispatch_get_main_queue(), ^{
      AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef) @{(__bridge id)kAXTrustedCheckOptionPrompt : @YES});
    });
    return;
  }
  DeclareActivity();
}

static void ReportPermission(void) {
  static int last = -1;
  int granted = CGPreflightPostEventAccess() || AXIsProcessTrusted();
  if (granted != last) Emit(@{@"granted" : granted ? @YES : @NO});
  last = granted;
}

static void OnReconfiguration(CGDirectDisplayID display, CGDisplayChangeSummaryFlags flags, void *info) {
  (void)display, (void)flags, (void)info;
}

static dispatch_source_t Timer(dispatch_queue_t on, dispatch_block_t handler) {
  dispatch_source_t timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, DISPATCH_TIMER_STRICT, on);
  dispatch_source_set_event_handler(timer, handler);
  dispatch_source_set_timer(timer, DISPATCH_TIME_FOREVER, DISPATCH_TIME_FOREVER, 0);
  dispatch_resume(timer);
  return timer;
}

int RunInput(void) {
  id<NSObject> activity = [NSProcessInfo.processInfo beginActivityWithOptions:NSActivityUserInitiatedAllowingIdleSystemSleep | NSActivityLatencyCritical
                                                                       reason:@"Input from a connected device"];
  queue = dispatch_queue_create(
      "dev.xrra.input", dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INTERACTIVE, 0));
  source = CGEventSourceCreate(kCGEventSourceStateHIDSystemState);
  // Otherwise the computer's own mouse and keyboard stop for a quarter second after each event.
  CGEventSourceSetLocalEventsSuppressionInterval(source, 0);
  doubleClickTime = NSEvent.doubleClickInterval;
  repeatDelay = NSEvent.keyRepeatDelay;
  repeatInterval = fmax(NSEvent.keyRepeatInterval, 0.01);
  pointerAt = -1;
  pressNumber = PressesSoFar();

  repeatTimer = Timer(queue, ^{
    if (repeatKey < 0) return;
    if (!PostVolumeKey(repeatKey, YES)) PostKey(repeatKey, YES, YES);
  });
  zoomTimer = Timer(queue, ^{
    EndZoom();
  });
  static dispatch_source_t permissionTimer; // a local one could be freed while it is still needed
  permissionTimer = Timer(dispatch_get_main_queue(), ^{
    ReportPermission();
  });
  dispatch_source_set_timer(permissionTimer, DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC, NSEC_PER_SEC / 2);

  ReadMessages(
      queue,
      ^(NSDictionary *message) {
        Perform(message);
      },
      ^{
        ReleaseAll();
        _exit(0);
      });
  // Registering is what keeps this process's view of the monitors current.
  CGDisplayRegisterReconfigurationCallback(OnReconfiguration, NULL);
  CFRunLoopRun();
  [NSProcessInfo.processInfo endActivity:activity];
  return 0;
}
