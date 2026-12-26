// SPDX-License-Identifier: MIT
#pragma once

// Control protocol. Mirrored by apps/desktop/src/displays/windows-layout.ts; raise kProtocol on any change.

#include <windows.h>
#include <winioctl.h>
#include <stdint.h>

namespace xrra {

// {d67949af-2158-4651-964c-2fbfa7c6790a}
inline constexpr GUID kInterface = {0xd67949af, 0x2158, 0x4651, {0x96, 0x4c, 0x2f, 0xbf, 0xa7, 0xc6, 0x79, 0x0a}};

inline constexpr uint32_t kProtocol = 1;
inline constexpr uint32_t kMaxMonitors = 16;

inline constexpr DWORD kReadWrite = FILE_READ_DATA | FILE_WRITE_DATA;
inline constexpr DWORD kIoVersion = CTL_CODE(FILE_DEVICE_UNKNOWN, 0x800, METHOD_BUFFERED, FILE_ANY_ACCESS);
inline constexpr DWORD kIoAdd = CTL_CODE(FILE_DEVICE_UNKNOWN, 0x801, METHOD_BUFFERED, kReadWrite);
inline constexpr DWORD kIoRemove = CTL_CODE(FILE_DEVICE_UNKNOWN, 0x802, METHOD_BUFFERED, kReadWrite);
inline constexpr DWORD kIoSetMode = CTL_CODE(FILE_DEVICE_UNKNOWN, 0x803, METHOD_BUFFERED, kReadWrite);
inline constexpr DWORD kIoQuery = CTL_CODE(FILE_DEVICE_UNKNOWN, 0x804, METHOD_BUFFERED, kReadWrite);

struct Mode {
  uint32_t width;
  uint32_t height;
  uint32_t hz;
};

struct VersionOut {
  uint32_t protocol;
  // STATUS_SUCCESS once monitors can be added, STATUS_DEVICE_NOT_READY while starting, else why it failed.
  int32_t adapterStatus;
  uint32_t maxMonitors;
  uint32_t monitors;
};

struct AddIn {
  // Chosen by the caller, not zero. The same id always presents the same monitor to Windows.
  uint32_t id;
  Mode mode;
  // ASCII; the first 13 characters are what Windows shows.
  char name[16];
};

struct RemoveIn {
  uint32_t id;
};

struct SetModeIn {
  uint32_t id;
  Mode mode;
};

// Where Windows put the monitor: adapterId and id of its DISPLAYCONFIG_PATH_TARGET_INFO.
struct TargetOut {
  uint32_t targetId;
  uint32_t adapterLow;
  int32_t adapterHigh;
  uint32_t connector;
};

struct QueryIn {
  uint32_t id;
};

struct QueryOut {
  TargetOut target;
  Mode mode;
  uint32_t swapChains;
  uint64_t frames;
};

static_assert(sizeof(VersionOut) == 16);
static_assert(sizeof(AddIn) == 32);
static_assert(sizeof(SetModeIn) == 16);
static_assert(sizeof(TargetOut) == 16);
static_assert(sizeof(QueryOut) == 40);

}  // namespace xrra
