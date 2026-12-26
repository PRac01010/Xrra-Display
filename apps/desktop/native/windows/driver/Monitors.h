// SPDX-License-Identifier: MIT
#pragma once

#include "Frames.h"
#include "Protocol.h"

namespace xrra {

// The virtual graphics card and everything plugged into it. One per device node.
//
// Every monitor belongs to the file handle that added it and leaves when that handle closes, which
// Windows guarantees even if the app is killed.
class Monitors {
 public:
  explicit Monitors(WDFDEVICE device) : device_(device) {}
  Monitors(const Monitors&) = delete;
  Monitors& operator=(const Monitors&) = delete;

  void StartAdapter();
  void OnAdapterGone();

  VersionOut Version();
  NTSTATUS Add(WDFFILEOBJECT owner, const AddIn& in, TargetOut& out);
  NTSTATUS Remove(WDFFILEOBJECT owner, uint32_t id);
  NTSTATUS SetMode(WDFFILEOBJECT owner, const SetModeIn& in, TargetOut& out);
  NTSTATUS Query(uint32_t id, QueryOut& out);
  void RemoveAll(WDFFILEOBJECT owner);

 private:
  struct Slot {
    AddIn as;  // id 0 when free
    WDFFILEOBJECT owner;
    IDDCX_MONITOR monitor;
    TargetOut target;
  };

  NTSTATUS AdapterStatus() const;
  Slot* Find(uint32_t id);
  NTSTATUS PlugIn(Slot& slot);
  void Unplug(Slot& slot);

  const WDFDEVICE device_;
  // Held across calls into IddCx. The callbacks IddCx makes meanwhile must not need it: they use only
  // the mode table and the monitor's own context.
  SRWLOCK lock_ = SRWLOCK_INIT;
  IDDCX_ADAPTER adapter_ = nullptr;
  NTSTATUS startStatus_ = STATUS_DEVICE_NOT_READY;
  // The index is the connector number.
  Slot slots_[kMaxMonitors] = {};
};

EVT_IDD_CX_PARSE_MONITOR_DESCRIPTION OnParseMonitorDescription;
EVT_IDD_CX_MONITOR_GET_DEFAULT_DESCRIPTION_MODES OnGetDefaultDescriptionModes;
EVT_IDD_CX_MONITOR_QUERY_TARGET_MODES OnQueryTargetModes;

}  // namespace xrra

// Outside the namespace because the WDF macros build linker names from these.
struct AdapterContext {
  xrra::Monitors* monitors;
  // Kept here because Windows may report before IddCxAdapterInitAsync has returned the adapter.
  LONG finished;
  NTSTATUS status;
};
WDF_DECLARE_CONTEXT_TYPE_WITH_NAME(AdapterContext, GetAdapterContext)

struct MonitorContext {
  uint32_t id;
  xrra::FrameSink* frames;
};
WDF_DECLARE_CONTEXT_TYPE_WITH_NAME(MonitorContext, GetMonitorContext)
