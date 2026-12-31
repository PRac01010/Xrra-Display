/** The few Windows calls the monitor backends need. Slow ones run on koffi's worker threads. */
import { createRequire } from 'node:module';
import {
  DEVICE_INFO,
  DEVMODE_SIZE,
  deviceInfo,
  emptyDevMode,
  emptyDisplayDevice,
  encodeDevMode,
  MODE_SIZE,
  PATH_SIZE,
  type PixelMode,
  parseDevMode,
  parseDisplayDevice,
  scaleOf,
  scaleStep,
  type TargetId,
  type Topology,
} from './windows-layout.ts';
import { startPulse } from './windows-pulse.ts';

export const ERROR_ACCESS_DENIED = 5;
export const DISP_CHANGE_BADMODE = -2;

const ERROR_INSUFFICIENT_BUFFER = 122;
const DEVICES_PRESENT = 0;
const DEVICES_ALL = 1;
const QDC_ALL_PATHS = 1;
const QDC_ONLY_ACTIVE_PATHS = 2;
const SDC_EXTENDED = 0x84; // APPLY | TOPOLOGY_EXTEND
const SDC_REMEMBERED = 0x8f; // APPLY | USE_DATABASE_CURRENT
const SDC_SUPPLIED = 0x6a0; // APPLY | USE_SUPPLIED_DISPLAY_CONFIG | SAVE_TO_DATABASE | ALLOW_CHANGES
const CDS_UPDATEREGISTRY = 1;
const ENUM_CURRENT_SETTINGS = 0xffffffff;

const OPEN =
  'intptr_t __stdcall CreateFileW(str16 name, uint32_t access, uint32_t share, void *security, uint32_t how, uint32_t flags, void *template)';
const CLOSE = 'int __stdcall CloseHandle(intptr_t handle)';
const SELF = 'intptr_t __stdcall GetCurrentThread()';
const PRIORITY = 'int __stdcall SetThreadPriority(intptr_t thread, int priority)';
// Returns its status directly. DeviceIoControl would leave it in the worker thread's GetLastError.
const SEND =
  'int32_t __stdcall NtDeviceIoControlFile(intptr_t file, void *event, void *apc, void *context, void *block, uint32_t code, const void *input, uint32_t inputSize, void *output, uint32_t outputSize)';

export interface Device {
  /** Sends one request. `status` is an NTSTATUS, 0 on success. */
  request(code: number, input?: Buffer, outputSize?: number): Promise<{ status: number; output: Buffer }>;
  close(): void;
}

export interface Native {
  /** Null if no such device is present. Throws if it is there but cannot be opened. */
  open(interfaceGuid: Buffer): Device | null;
  /** Whether such a device has been set up here, even if its driver is not running. */
  known(interfaceGuid: Buffer): boolean;
  /**
   * Repeats a request on a handle of its own, whatever the app is doing. Resolves after the first, with a function
   * that ends it.
   */
  repeat(interfaceGuid: Buffer, code: number, input: Buffer, everyMs: number): Promise<() => void>;
  topology(which: 'active' | 'all'): Promise<Topology>;
  /**
   * Applies an arrangement: ours, the one Windows remembers for the monitors that are there now, or its last
   * extended one. Resolves with a Windows error code.
   */
  arrange(how: Topology | 'remembered' | 'extended'): Promise<number>;
  /** `\\.\DISPLAYn` for a path's source. */
  sourceName(source: TargetId): string | null;
  /** The place of `\\.\DISPLAYn` in the list that Windows gives to programs, by which Chromium captures it. */
  screenNumber(sourceName: string): number | null;
  /** The sizes a monitor has when nothing is turned. */
  modes(sourceName: string): PixelMode[];
  currentMode(sourceName: string): ReturnType<typeof parseDevMode> | null;
  /** Resolves with a DISP_CHANGE code, 0 on success. */
  setMode(sourceName: string, mode: PixelMode): Promise<number>;
  scale(source: TargetId): number | null;
  /** False if Windows refused. */
  setScale(source: TargetId, scale: number): Promise<boolean>;
}

type Callback<T> = (error: unknown, result: T) => void;
interface Slow<T> {
  async(...args: unknown[]): void;
  (...args: unknown[]): T;
}

/** koffi keeps only the addresses of buffers, so `args` must stay referenced until the call returns. */
const slowly = <T>(fn: Slow<T>, ...args: unknown[]): Promise<T> =>
  new Promise((resolve, reject) => {
    const done: Callback<T> = (error, result) => {
      void args.length;
      if (error) reject(error);
      else resolve(result);
    };
    fn.async(...args, done);
  });

export function loadNative(): Native {
  // The packaged main process is CommonJS, tests and tools are ES modules.
  const load = typeof require === 'function' ? require : createRequire(import.meta.url);
  const koffi = load('koffi') as typeof import('koffi');
  const user32 = koffi.load('user32.dll');
  const kernel32 = koffi.load('kernel32.dll');
  const cfgmgr32 = koffi.load('cfgmgr32.dll');
  const ntdll = koffi.load('ntdll.dll');

  const listSize = cfgmgr32.func(
    'uint32_t __stdcall CM_Get_Device_Interface_List_SizeW(void *length, const void *guid, void *id, uint32_t flags)',
  );
  const list = cfgmgr32.func(
    'uint32_t __stdcall CM_Get_Device_Interface_ListW(const void *guid, void *id, void *out, uint32_t length, uint32_t flags)',
  );
  const createFile = kernel32.func(OPEN);
  const closeHandle = kernel32.func(CLOSE);
  const lastError = kernel32.func('uint32_t __stdcall GetLastError()');
  const deviceIo = ntdll.func(SEND) as unknown as Slow<number>;

  const bufferSizes = user32.func(
    'int32_t __stdcall GetDisplayConfigBufferSizes(uint32_t flags, void *paths, void *modes)',
  );
  const query = user32.func(
    'int32_t __stdcall QueryDisplayConfig(uint32_t flags, void *pathCount, void *paths, void *modeCount, void *modes, void *topology)',
  ) as unknown as Slow<number>;
  const setConfig = user32.func(
    'int32_t __stdcall SetDisplayConfig(uint32_t pathCount, void *paths, uint32_t modeCount, void *modes, uint32_t flags)',
  ) as unknown as Slow<number>;
  const getInfo = user32.func('int32_t __stdcall DisplayConfigGetDeviceInfo(void *packet)');
  const setInfo = user32.func('int32_t __stdcall DisplayConfigSetDeviceInfo(void *packet)') as unknown as Slow<number>;
  const enumDevices = user32.func(
    'int __stdcall EnumDisplayDevicesW(void *adapter, uint32_t index, void *device, uint32_t flags)',
  );
  const enumSettings = user32.func(
    'int __stdcall EnumDisplaySettingsExW(str16 name, uint32_t index, void *mode, uint32_t flags)',
  );
  const changeSettings = user32.func(
    'int32_t __stdcall ChangeDisplaySettingsExW(str16 name, void *mode, void *window, uint32_t flags, void *param)',
  ) as unknown as Slow<number>;

  const devicePath = (guid: Buffer, which = DEVICES_PRESENT): string | null => {
    const length = Buffer.alloc(4);
    if (listSize(length, guid, null, which) !== 0 || length.readUInt32LE() <= 1) return null;
    const names = Buffer.alloc(length.readUInt32LE() * 2);
    if (list(guid, null, names, names.length / 2, which) !== 0) return null;
    return names.toString('utf16le').split('\0')[0] || null;
  };

  const scaleRange = (source: TargetId) => {
    const packet = deviceInfo(DEVICE_INFO.GET_SCALE, 32, source);
    if (getInfo(packet) !== 0) return null;
    return { min: packet.readInt32LE(20), current: packet.readInt32LE(24), max: packet.readInt32LE(28) };
  };

  return {
    known: (guid) => devicePath(guid, DEVICES_ALL) !== null,

    open(guid) {
      const path = devicePath(guid);
      if (!path) return null;
      const handle = createFile(path, 0xc0000000, 3, null, 3, 0x80, null);
      if (BigInt.asUintN(64, BigInt(handle)) === 0xffffffffffffffffn) {
        throw Object.assign(new Error('Opening the display driver failed'), { code: lastError() });
      }
      let open = true;
      return {
        async request(code, input = Buffer.alloc(0), outputSize = 0) {
          const output = Buffer.alloc(outputSize);
          const block = Buffer.alloc(16);
          const args = [handle, null, null, null, block, code, input, input.length, output, outputSize];
          return { status: (await slowly(deviceIo, ...args)) >>> 0, output };
        },
        close() {
          if (open) closeHandle(handle);
          open = false;
        },
      };
    },

    async repeat(guid, code, input, everyMs) {
      const path = devicePath(guid);
      if (!path) throw new Error('The display driver is not there');
      const prototypes = { open: OPEN, close: CLOSE, send: SEND, self: SELF, priority: PRIORITY };
      return startPulse({ koffi: load.resolve('koffi'), prototypes, path, code, input, everyMs });
    },

    async topology(which) {
      const flags = which === 'all' ? QDC_ALL_PATHS : QDC_ONLY_ACTIVE_PATHS;
      const counts = Buffer.alloc(8);
      const [pathCount, modeCount] = [counts.subarray(0, 4), counts.subarray(4)];
      let error = 0;
      // Displays may come and go between asking for the size and asking for the data.
      for (let attempt = 0; attempt < 8; attempt++) {
        error = bufferSizes(flags, pathCount, modeCount);
        if (error) break;
        const paths = Buffer.alloc(pathCount.readUInt32LE() * PATH_SIZE);
        const modes = Buffer.alloc(modeCount.readUInt32LE() * MODE_SIZE);
        error = await slowly(query, flags, pathCount, paths, modeCount, modes, null);
        if (!error) {
          return {
            paths: paths.subarray(0, pathCount.readUInt32LE() * PATH_SIZE),
            modes: modes.subarray(0, modeCount.readUInt32LE() * MODE_SIZE),
          };
        }
        if (error !== ERROR_INSUFFICIENT_BUFFER) break;
      }
      throw Object.assign(new Error('Reading the display arrangement failed'), { code: error });
    },

    arrange: (how) =>
      typeof how === 'string'
        ? slowly(setConfig, 0, null, 0, null, how === 'remembered' ? SDC_REMEMBERED : SDC_EXTENDED)
        : slowly(
            setConfig,
            how.paths.length / PATH_SIZE,
            how.paths,
            how.modes.length / MODE_SIZE,
            how.modes,
            SDC_SUPPLIED,
          ),

    sourceName(source) {
      const packet = deviceInfo(DEVICE_INFO.SOURCE_NAME, 84, source);
      return getInfo(packet) === 0 ? (packet.toString('utf16le', 20).split('\0')[0] ?? null) : null;
    },

    screenNumber(sourceName) {
      for (let i = 0; ; i++) {
        const device = emptyDisplayDevice();
        if (enumDevices(null, i, device, 0) === 0) return null;
        const { name, active } = parseDisplayDevice(device);
        if (active && name === sourceName) return i;
      }
    },

    modes(sourceName) {
      const found: PixelMode[] = [];
      const mode = emptyDevMode();
      for (let i = 0; enumSettings(sourceName, i, mode, 0) !== 0; i++) {
        const { width, height, hz, orientation } = parseDevMode(mode);
        // While a monitor is turned, Windows lists its sizes turned as well.
        found.push(orientation % 2 ? { width: height, height: width, hz } : { width, height, hz });
      }
      return found;
    },

    currentMode(sourceName) {
      const mode = emptyDevMode();
      return enumSettings(sourceName, ENUM_CURRENT_SETTINGS, mode, 0) !== 0
        ? parseDevMode(mode.subarray(0, DEVMODE_SIZE))
        : null;
    },

    setMode: (sourceName, mode) =>
      slowly(changeSettings, sourceName, encodeDevMode(mode), null, CDS_UPDATEREGISTRY, null),

    scale(source) {
      const range = scaleRange(source);
      return range && scaleOf(range);
    },

    async setScale(source, scale) {
      const range = scaleRange(source);
      if (!range) return false;
      const step = scaleStep(scale, range);
      if (step === range.current) return true;
      const packet = deviceInfo(DEVICE_INFO.SET_SCALE, 24, source);
      packet.writeInt32LE(step, 20);
      return (await slowly(setInfo, packet)) === 0;
    },
  };
}
