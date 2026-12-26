// SPDX-License-Identifier: MIT
//
// Entry points and the control interface. Written against Microsoft's IddCx documentation, with the
// MS-PL IndirectDisplay sample as API reference.
#include "Monitors.h"

#include <new>

using namespace xrra;

struct DeviceContext {
  Monitors* monitors;
};
WDF_DECLARE_CONTEXT_TYPE_WITH_NAME(DeviceContext, GetDeviceContext)

namespace {

Monitors& MonitorsOf(WDFDEVICE device) { return *GetDeviceContext(device)->monitors; }

template <typename T>
NTSTATUS Input(WDFREQUEST request, const T*& in) {
  void* buffer = nullptr;
  const NTSTATUS status = WdfRequestRetrieveInputBuffer(request, sizeof(T), &buffer, nullptr);
  in = static_cast<const T*>(buffer);
  return status;
}

template <typename T>
NTSTATUS Output(WDFREQUEST request, T*& out) {
  void* buffer = nullptr;
  const NTSTATUS status = WdfRequestRetrieveOutputBuffer(request, sizeof(T), &buffer, nullptr);
  out = static_cast<T*>(buffer);
  return status;
}

// The input is copied first because METHOD_BUFFERED uses one buffer for both directions.
template <typename In, typename Out, typename Call>
NTSTATUS Exchange(WDFREQUEST request, ULONG_PTR& written, Call call) {
  const In* in;
  Out* out;
  NTSTATUS status = Input(request, in);
  if (!NT_SUCCESS(status)) return status;
  status = Output(request, out);
  if (!NT_SUCCESS(status)) return status;
  const In copy = *in;
  Out result{};
  status = call(copy, result);
  if (!NT_SUCCESS(status)) return status;
  *out = result;
  written = sizeof(Out);
  return status;
}

NTSTATUS Control(Monitors& monitors, WDFREQUEST request, ULONG code, ULONG_PTR& written) {
  const WDFFILEOBJECT caller = WdfRequestGetFileObject(request);
  switch (code) {
    case kIoVersion: {
      VersionOut* out;
      const NTSTATUS status = Output(request, out);
      if (!NT_SUCCESS(status)) return status;
      *out = monitors.Version();
      written = sizeof(*out);
      return STATUS_SUCCESS;
    }
    case kIoAdd:
      return Exchange<AddIn, TargetOut>(
          request, written, [&](const AddIn& in, TargetOut& out) { return monitors.Add(caller, in, out); });
    case kIoSetMode:
      return Exchange<SetModeIn, TargetOut>(
          request, written, [&](const SetModeIn& in, TargetOut& out) { return monitors.SetMode(caller, in, out); });
    case kIoQuery:
      return Exchange<QueryIn, QueryOut>(
          request, written, [&](const QueryIn& in, QueryOut& out) { return monitors.Query(in.id, out); });
    case kIoRemove: {
      const RemoveIn* in;
      const NTSTATUS status = Input(request, in);
      return NT_SUCCESS(status) ? monitors.Remove(caller, in->id) : status;
    }
    default:
      return STATUS_INVALID_DEVICE_REQUEST;
  }
}

}  // namespace

extern "C" DRIVER_INITIALIZE DriverEntry;
static EVT_WDF_DRIVER_DEVICE_ADD OnDeviceAdd;
static EVT_WDF_DEVICE_D0_ENTRY OnD0Entry;
static EVT_WDF_OBJECT_CONTEXT_CLEANUP OnDeviceCleanup;
static EVT_WDF_FILE_CLEANUP OnFileCleanup;
static EVT_IDD_CX_DEVICE_IO_CONTROL OnDeviceIoControl;
static EVT_IDD_CX_ADAPTER_INIT_FINISHED OnAdapterInitFinished;
static EVT_IDD_CX_ADAPTER_COMMIT_MODES OnAdapterCommitModes;
static EVT_IDD_CX_MONITOR_ASSIGN_SWAPCHAIN OnAssignSwapChain;
static EVT_IDD_CX_MONITOR_UNASSIGN_SWAPCHAIN OnUnassignSwapChain;

_Use_decl_annotations_ extern "C" NTSTATUS DriverEntry(PDRIVER_OBJECT driver, PUNICODE_STRING registryPath) {
  WDF_DRIVER_CONFIG config;
  WDF_DRIVER_CONFIG_INIT(&config, OnDeviceAdd);
  return WdfDriverCreate(driver, registryPath, WDF_NO_OBJECT_ATTRIBUTES, &config, WDF_NO_HANDLE);
}

_Use_decl_annotations_ NTSTATUS OnDeviceAdd(WDFDRIVER, PWDFDEVICE_INIT init) {
  WDF_PNPPOWER_EVENT_CALLBACKS power;
  WDF_PNPPOWER_EVENT_CALLBACKS_INIT(&power);
  power.EvtDeviceD0Entry = OnD0Entry;
  WdfDeviceInitSetPnpPowerEventCallbacks(init, &power);

  WDF_FILEOBJECT_CONFIG file;
  WDF_FILEOBJECT_CONFIG_INIT(&file, WDF_NO_EVENT_CALLBACK, WDF_NO_EVENT_CALLBACK, OnFileCleanup);
  WdfDeviceInitSetFileObjectConfig(init, &file, WDF_NO_OBJECT_ATTRIBUTES);

  IDD_CX_CLIENT_CONFIG idd;
  IDD_CX_CLIENT_CONFIG_INIT(&idd);
  idd.EvtIddCxDeviceIoControl = OnDeviceIoControl;
  idd.EvtIddCxAdapterInitFinished = OnAdapterInitFinished;
  idd.EvtIddCxAdapterCommitModes = OnAdapterCommitModes;
  idd.EvtIddCxParseMonitorDescription = OnParseMonitorDescription;
  idd.EvtIddCxMonitorGetDefaultDescriptionModes = OnGetDefaultDescriptionModes;
  idd.EvtIddCxMonitorQueryTargetModes = OnQueryTargetModes;
  idd.EvtIddCxMonitorAssignSwapChain = OnAssignSwapChain;
  idd.EvtIddCxMonitorUnassignSwapChain = OnUnassignSwapChain;
  NTSTATUS status = IddCxDeviceInitConfig(init, &idd);
  if (!NT_SUCCESS(status)) return status;

  WDF_OBJECT_ATTRIBUTES attributes;
  WDF_OBJECT_ATTRIBUTES_INIT_CONTEXT_TYPE(&attributes, DeviceContext);
  attributes.EvtCleanupCallback = OnDeviceCleanup;
  WDFDEVICE device;
  status = WdfDeviceCreate(&init, &attributes, &device);
  if (!NT_SUCCESS(status)) return status;

  Monitors* monitors = new (std::nothrow) Monitors(device);
  if (!monitors) return STATUS_INSUFFICIENT_RESOURCES;
  GetDeviceContext(device)->monitors = monitors;

  status = IddCxDeviceInitialize(device);
  if (!NT_SUCCESS(status)) return status;
  return WdfDeviceCreateDeviceInterface(device, &kInterface, nullptr);
}

_Use_decl_annotations_ VOID OnDeviceCleanup(WDFOBJECT device) {
  DeviceContext* context = GetDeviceContext(device);
  delete context->monitors;
  context->monitors = nullptr;
}

_Use_decl_annotations_ NTSTATUS OnD0Entry(WDFDEVICE device, WDF_POWER_DEVICE_STATE) {
  // A failure is reported through the version request: the app can explain it, Device Manager cannot.
  MonitorsOf(device).StartAdapter();
  return STATUS_SUCCESS;
}

_Use_decl_annotations_ VOID OnFileCleanup(WDFFILEOBJECT file) {
  MonitorsOf(WdfFileObjectGetDevice(file)).RemoveAll(file);
}

_Use_decl_annotations_ VOID OnDeviceIoControl(WDFDEVICE device, WDFREQUEST request, size_t, size_t, ULONG code) {
  ULONG_PTR written = 0;
  const NTSTATUS status = Control(MonitorsOf(device), request, code, written);
  WdfRequestCompleteWithInformation(request, status, written);
}

_Use_decl_annotations_ NTSTATUS OnAdapterInitFinished(IDDCX_ADAPTER adapter, const IDARG_IN_ADAPTER_INIT_FINISHED* in) {
  AdapterContext* context = GetAdapterContext(adapter);
  context->status = in->AdapterInitStatus;
  WriteRelease(&context->finished, 1);
  return STATUS_SUCCESS;
}

// There is no hardware to program: IddCx assigns a new swap chain by itself.
_Use_decl_annotations_ NTSTATUS OnAdapterCommitModes(IDDCX_ADAPTER, const IDARG_IN_COMMITMODES*) {
  return STATUS_SUCCESS;
}

_Use_decl_annotations_ NTSTATUS OnAssignSwapChain(IDDCX_MONITOR monitor, const IDARG_IN_SETSWAPCHAIN* in) {
  return GetMonitorContext(monitor)->frames->Start(*in);
}

_Use_decl_annotations_ NTSTATUS OnUnassignSwapChain(IDDCX_MONITOR monitor) {
  if (FrameSink* frames = GetMonitorContext(monitor)->frames) frames->Stop();
  return STATUS_SUCCESS;
}
