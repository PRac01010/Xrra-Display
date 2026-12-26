// SPDX-License-Identifier: MIT
#include "Monitors.h"

#include "Edid.h"

#include <new>

namespace xrra {

namespace {

class Lock {
 public:
  explicit Lock(SRWLOCK& lock) : lock_(lock) { AcquireSRWLockExclusive(&lock_); }
  ~Lock() { ReleaseSRWLockExclusive(&lock_); }
  Lock(const Lock&) = delete;
  Lock& operator=(const Lock&) = delete;

 private:
  SRWLOCK& lock_;
};

constexpr uint32_t kMinSide = 320;
constexpr uint32_t kMaxShortSide = 4096;
constexpr uint32_t kMaxLongSide = 8192;
constexpr uint32_t kFallbackHz = 60;

bool Valid(const Mode& mode) {
  const uint32_t longer = mode.width > mode.height ? mode.width : mode.height;
  const uint32_t shorter = mode.width > mode.height ? mode.height : mode.width;
  return shorter >= kMinSide && shorter <= kMaxShortSide && longer <= kMaxLongSide && mode.width % 2 == 0 &&
         mode.height % 2 == 0 && mode.hz >= 24 && mode.hz <= 240;
}

// What a monitor offers: the requested mode, the same screen turned, and both at 60 Hz. Turning a tablet
// or slowing it down is then an ordinary mode change, without unplugging the monitor.
class ModeList {
 public:
  explicit ModeList(const Mode& mode) {
    Add(mode);
    Add({mode.height, mode.width, mode.hz});
    Add({mode.width, mode.height, kFallbackHz});
    Add({mode.height, mode.width, kFallbackHz});
  }
  bool Has(const Mode& mode) const {
    for (uint32_t i = 0; i < count_; i++) {
      const Mode& m = modes_[i];
      if (m.width == mode.width && m.height == mode.height && m.hz == mode.hz) return true;
    }
    return false;
  }
  uint32_t Count() const { return count_; }
  const Mode& operator[](uint32_t i) const { return modes_[i]; }

 private:
  void Add(const Mode& mode) {
    if (!Has(mode)) modes_[count_++] = mode;
  }
  Mode modes_[4]{};
  uint32_t count_ = 0;
};

// EvtIddCxParseMonitorDescription is given an EDID and nothing else, not even the device, so a monitor's
// modes have to be findable from the id inside its EDID.
class ModeTable {
 public:
  void Set(size_t slot, uint32_t id, const Mode& mode) {
    Lock held(lock_);
    entries_[slot] = {id, mode};
  }
  void Clear(size_t slot) { Set(slot, 0, {}); }
  bool Get(uint32_t id, Mode& mode) {
    Lock held(lock_);
    for (const Entry& entry : entries_) {
      if (id == 0 || entry.id != id) continue;
      mode = entry.mode;
      return true;
    }
    return false;
  }

 private:
  struct Entry {
    uint32_t id;
    Mode mode;
  };
  SRWLOCK lock_ = SRWLOCK_INIT;
  Entry entries_[kMaxMonitors] = {};
} g_modes;

DISPLAYCONFIG_VIDEO_SIGNAL_INFO Signal(const Mode& mode, UINT32 vSyncFreqDivider) {
  DISPLAYCONFIG_VIDEO_SIGNAL_INFO info{};
  info.pixelRate = static_cast<UINT64>(mode.width) * mode.height * mode.hz;
  info.hSyncFreq = {mode.hz * mode.height, 1};
  info.vSyncFreq = {mode.hz, 1};
  info.activeSize = {mode.width, mode.height};
  info.totalSize = info.activeSize;
  info.AdditionalSignalInfo.videoStandard = 255;
  info.AdditionalSignalInfo.vSyncFreqDivider = vSyncFreqDivider;
  info.scanLineOrdering = DISPLAYCONFIG_SCANLINE_ORDERING_PROGRESSIVE;
  return info;
}

IDDCX_TARGET_MODE TargetMode(const Mode& mode) {
  IDDCX_TARGET_MODE target{};
  target.Size = sizeof(target);
  target.TargetVideoSignalInfo.targetVideoSignalInfo = Signal(mode, 1);
  return target;
}

void ForgetFrames(WDFOBJECT monitor) {
  MonitorContext* context = GetMonitorContext(monitor);
  delete context->frames;
  context->frames = nullptr;
}

void ForgetAdapter(WDFOBJECT adapter) {
  if (Monitors* monitors = GetAdapterContext(adapter)->monitors) monitors->OnAdapterGone();
}

}  // namespace

void Monitors::StartAdapter() {
  Lock held(lock_);
  // Also reached when the PC wakes up, with the adapter still there.
  if (adapter_) return;

  IDDCX_ENDPOINT_VERSION version{};
  version.Size = sizeof(version);
  version.MajorVer = 1;

  IDDCX_ADAPTER_CAPS caps{};
  caps.Size = sizeof(caps);
  caps.MaxMonitorsSupported = kMaxMonitors;
  caps.EndPointDiagnostics.Size = sizeof(caps.EndPointDiagnostics);
  caps.EndPointDiagnostics.TransmissionType = IDDCX_TRANSMISSION_TYPE_WIRED_OTHER;
  caps.EndPointDiagnostics.GammaSupport = IDDCX_FEATURE_IMPLEMENTATION_NONE;
  caps.EndPointDiagnostics.pEndPointFriendlyName = L"Xrra Display";
  caps.EndPointDiagnostics.pEndPointManufacturerName = L"Xrra Display";
  caps.EndPointDiagnostics.pEndPointModelName = L"Virtual monitor";
  caps.EndPointDiagnostics.pHardwareVersion = &version;
  caps.EndPointDiagnostics.pFirmwareVersion = &version;

  WDF_OBJECT_ATTRIBUTES attributes;
  WDF_OBJECT_ATTRIBUTES_INIT_CONTEXT_TYPE(&attributes, AdapterContext);
  attributes.EvtCleanupCallback = ForgetAdapter;

  IDARG_IN_ADAPTER_INIT in{};
  in.WdfDevice = device_;
  in.pCaps = &caps;
  in.ObjectAttributes = &attributes;
  IDARG_OUT_ADAPTER_INIT out{};
  startStatus_ = IddCxAdapterInitAsync(&in, &out);
  if (!NT_SUCCESS(startStatus_)) return;
  adapter_ = out.AdapterObject;
  GetAdapterContext(adapter_)->monitors = this;
}

NTSTATUS Monitors::AdapterStatus() const {
  if (!adapter_) return NT_SUCCESS(startStatus_) ? STATUS_DEVICE_NOT_READY : startStatus_;
  AdapterContext* context = GetAdapterContext(adapter_);
  return ReadAcquire(&context->finished) ? context->status : STATUS_DEVICE_NOT_READY;
}

void Monitors::OnAdapterGone() {
  Lock held(lock_);
  adapter_ = nullptr;
  startStatus_ = STATUS_DEVICE_NOT_READY;
  // Its monitors were its children and went with it.
  for (size_t i = 0; i < kMaxMonitors; i++) {
    slots_[i] = {};
    g_modes.Clear(i);
  }
}

VersionOut Monitors::Version() {
  Lock held(lock_);
  VersionOut out{kProtocol, AdapterStatus(), kMaxMonitors, 0};
  for (const Slot& slot : slots_) out.monitors += slot.as.id != 0;
  return out;
}

Monitors::Slot* Monitors::Find(uint32_t id) {
  for (Slot& slot : slots_)
    if (id != 0 && slot.as.id == id) return &slot;
  return nullptr;
}

NTSTATUS Monitors::PlugIn(Slot& slot) {
  const size_t connector = static_cast<size_t>(&slot - slots_);
  g_modes.Set(connector, slot.as.id, slot.as.mode);

  Edid edid;
  BuildEdid(slot.as.id, slot.as.name, sizeof(slot.as.name), edid);

  IDDCX_MONITOR_INFO info{};
  info.Size = sizeof(info);
  info.MonitorType = DISPLAYCONFIG_OUTPUT_TECHNOLOGY_HDMI;
  info.ConnectorIndex = static_cast<UINT>(connector);
  info.MonitorDescription.Size = sizeof(info.MonitorDescription);
  info.MonitorDescription.Type = IDDCX_MONITOR_DESCRIPTION_TYPE_EDID;
  info.MonitorDescription.DataSize = kEdidSize;
  info.MonitorDescription.pData = edid;
  info.MonitorContainerId = kInterface;
  info.MonitorContainerId.Data1 = slot.as.id;

  WDF_OBJECT_ATTRIBUTES attributes;
  WDF_OBJECT_ATTRIBUTES_INIT_CONTEXT_TYPE(&attributes, MonitorContext);
  attributes.EvtCleanupCallback = ForgetFrames;

  IDARG_IN_MONITORCREATE in{};
  in.ObjectAttributes = &attributes;
  in.pMonitorInfo = &info;
  IDARG_OUT_MONITORCREATE out{};
  NTSTATUS status = IddCxMonitorCreate(adapter_, &in, &out);
  if (!NT_SUCCESS(status)) {
    g_modes.Clear(connector);
    return status;
  }

  MonitorContext* context = GetMonitorContext(out.MonitorObject);
  context->id = slot.as.id;
  context->frames = new (std::nothrow) FrameSink(adapter_);
  IDARG_OUT_MONITORARRIVAL arrival{};
  status = context->frames ? IddCxMonitorArrival(out.MonitorObject, &arrival) : STATUS_INSUFFICIENT_RESOURCES;
  if (!NT_SUCCESS(status)) {
    WdfObjectDelete(out.MonitorObject);
    g_modes.Clear(connector);
    return status;
  }
  slot.monitor = out.MonitorObject;
  slot.target = {arrival.OsTargetId, arrival.OsAdapterLuid.LowPart, arrival.OsAdapterLuid.HighPart,
                 static_cast<uint32_t>(connector)};
  return STATUS_SUCCESS;
}

void Monitors::Unplug(Slot& slot) {
  // Destroys the monitor object too, and with it the thread that takes its frames.
  if (slot.monitor) IddCxMonitorDeparture(slot.monitor);
  slot.monitor = nullptr;
  g_modes.Clear(static_cast<size_t>(&slot - slots_));
}

NTSTATUS Monitors::Add(WDFFILEOBJECT owner, const AddIn& in, TargetOut& out) {
  if (in.id == 0 || !Valid(in.mode)) return STATUS_INVALID_PARAMETER;
  Lock held(lock_);
  const NTSTATUS ready = AdapterStatus();
  if (!NT_SUCCESS(ready)) return ready;
  if (Find(in.id)) return STATUS_OBJECT_NAME_COLLISION;

  // Starting from the id keeps a monitor on the same connector from one day to the next.
  for (uint32_t i = 0; i < kMaxMonitors; i++) {
    Slot& slot = slots_[(in.id + i) % kMaxMonitors];
    if (slot.as.id != 0) continue;
    slot = {in, owner, nullptr, {}};
    const NTSTATUS status = PlugIn(slot);
    if (!NT_SUCCESS(status)) slot = {};
    out = slot.target;
    return status;
  }
  return STATUS_TOO_MANY_NODES;
}

NTSTATUS Monitors::Remove(WDFFILEOBJECT owner, uint32_t id) {
  Lock held(lock_);
  Slot* slot = Find(id);
  if (!slot) return STATUS_NOT_FOUND;
  if (slot->owner != owner) return STATUS_ACCESS_DENIED;
  Unplug(*slot);
  *slot = {};
  return STATUS_SUCCESS;
}

NTSTATUS Monitors::SetMode(WDFFILEOBJECT owner, const SetModeIn& in, TargetOut& out) {
  if (!Valid(in.mode)) return STATUS_INVALID_PARAMETER;
  Lock held(lock_);
  Slot* slot = Find(in.id);
  if (!slot) return STATUS_NOT_FOUND;
  if (slot->owner != owner) return STATUS_ACCESS_DENIED;

  if (!ModeList(slot->as.mode).Has(in.mode)) {
    slot->as.mode = in.mode;
    g_modes.Set(static_cast<size_t>(slot - slots_), in.id, in.mode);
    const ModeList modes(in.mode);
    IDDCX_TARGET_MODE targets[4];
    for (uint32_t i = 0; i < modes.Count(); i++) targets[i] = TargetMode(modes[i]);
    IDARG_IN_UPDATEMODES update{};
    update.Reason = IDDCX_UPDATE_REASON_OTHER;
    update.TargetModeCount = modes.Count();
    update.pTargetModes = targets;
    const NTSTATUS status = IddCxMonitorUpdateModes(slot->monitor, &update);
    if (!NT_SUCCESS(status)) return status;
  }
  out = slot->target;
  return STATUS_SUCCESS;
}

NTSTATUS Monitors::Query(uint32_t id, QueryOut& out) {
  Lock held(lock_);
  const Slot* slot = Find(id);
  if (!slot) return STATUS_NOT_FOUND;
  const FrameSink* frames = GetMonitorContext(slot->monitor)->frames;
  out = {slot->target, slot->as.mode, frames->SwapChains(), frames->Frames()};
  return STATUS_SUCCESS;
}

void Monitors::RemoveAll(WDFFILEOBJECT owner) {
  Lock held(lock_);
  for (Slot& slot : slots_) {
    if (slot.as.id == 0 || slot.owner != owner) continue;
    Unplug(slot);
    slot = {};
  }
}

_Use_decl_annotations_ NTSTATUS OnParseMonitorDescription(const IDARG_IN_PARSEMONITORDESCRIPTION* in,
                                                          IDARG_OUT_PARSEMONITORDESCRIPTION* out) {
  Mode mode;
  if (in->MonitorDescription.DataSize < kEdidSize ||
      !g_modes.Get(EdidId(static_cast<const uint8_t*>(in->MonitorDescription.pData)), mode)) {
    return STATUS_INVALID_PARAMETER;
  }
  const ModeList modes(mode);
  out->MonitorModeBufferOutputCount = modes.Count();
  out->PreferredMonitorModeIdx = 0;
  if (in->MonitorModeBufferInputCount == 0) return STATUS_SUCCESS;
  if (in->MonitorModeBufferInputCount < modes.Count()) return STATUS_BUFFER_TOO_SMALL;
  for (uint32_t i = 0; i < modes.Count(); i++) {
    IDDCX_MONITOR_MODE& monitor = in->pMonitorModes[i];
    monitor = {};
    monitor.Size = sizeof(monitor);
    monitor.Origin = IDDCX_MONITOR_MODE_ORIGIN_DRIVER;
    monitor.MonitorVideoSignalInfo = Signal(modes[i], 0);
  }
  return STATUS_SUCCESS;
}

// Only asked for monitors without an EDID. Ours always have one, but IddCx requires the callback.
_Use_decl_annotations_ NTSTATUS OnGetDefaultDescriptionModes(IDDCX_MONITOR,
                                                             const IDARG_IN_GETDEFAULTDESCRIPTIONMODES*,
                                                             IDARG_OUT_GETDEFAULTDESCRIPTIONMODES*) {
  return STATUS_NOT_IMPLEMENTED;
}

_Use_decl_annotations_ NTSTATUS OnQueryTargetModes(IDDCX_MONITOR monitor, const IDARG_IN_QUERYTARGETMODES* in,
                                                   IDARG_OUT_QUERYTARGETMODES* out) {
  Mode mode;
  if (!g_modes.Get(GetMonitorContext(monitor)->id, mode)) return STATUS_NOT_FOUND;
  const ModeList modes(mode);
  out->TargetModeBufferOutputCount = modes.Count();
  if (in->TargetModeBufferInputCount == 0) return STATUS_SUCCESS;
  if (in->TargetModeBufferInputCount < modes.Count()) return STATUS_BUFFER_TOO_SMALL;
  for (uint32_t i = 0; i < modes.Count(); i++) in->pTargetModes[i] = TargetMode(modes[i]);
  return STATUS_SUCCESS;
}

}  // namespace xrra
