// SPDX-License-Identifier: MIT
#include "Frames.h"

using Microsoft::WRL::ComPtr;

namespace xrra {

namespace {

constexpr DWORD kPollMs = 16;
constexpr int kFailuresBeforeSwitching = 3;

bool Same(LUID a, LUID b) { return a.LowPart == b.LowPart && a.HighPart == b.HighPart; }

}  // namespace

NTSTATUS FrameSink::Start(const IDARG_IN_SETSWAPCHAIN& args) {
  Stop();

  HRESULT hr = OpenDevice(args.RenderAdapterLuid);
  if (SUCCEEDED(hr)) {
    swapChain_ = args.hSwapChain;
    frameReady_ = args.hNextSurfaceAvailable;
    stop_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (stop_) thread_ = CreateThread(nullptr, 0, Thread, this, 0, nullptr);
    if (thread_) {
      failures_ = 0;
      swapChains_.fetch_add(1, std::memory_order_relaxed);
      return STATUS_SUCCESS;
    }
    if (stop_) CloseHandle(stop_);
    stop_ = nullptr;
    swapChain_ = nullptr;
  } else if (++failures_ >= kFailuresBeforeSwitching) {
    failures_ = 0;
    PreferAnotherAdapter(args.RenderAdapterLuid);
  }
  // Windows makes a new swap chain and asks again. Any other error code would terminate the driver.
  return STATUS_GRAPHICS_INDIRECT_DISPLAY_ABANDON_SWAPCHAIN;
}

void FrameSink::Stop() {
  if (!thread_) return;
  SetEvent(stop_);
  WaitForSingleObject(thread_, INFINITE);
  CloseHandle(thread_);
  CloseHandle(stop_);
  thread_ = nullptr;
  stop_ = nullptr;
}

HRESULT FrameSink::OpenDevice(LUID renderAdapter) {
  // Reused across mode changes: some graphics drivers leak a little with every device created.
  if (device_ && Same(deviceAdapter_, renderAdapter) && device_->GetDeviceRemovedReason() == S_OK) return S_OK;
  device_.Reset();

  ComPtr<IDXGIFactory4> factory;
  HRESULT hr = CreateDXGIFactory2(0, IID_PPV_ARGS(&factory));
  if (FAILED(hr)) return hr;
  ComPtr<IDXGIAdapter> adapter;
  hr = factory->EnumAdapterByLuid(renderAdapter, IID_PPV_ARGS(&adapter));
  if (FAILED(hr)) return hr;
  hr = D3D11CreateDevice(adapter.Get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0,
                         D3D11_SDK_VERSION, &device_, nullptr, nullptr);
  if (SUCCEEDED(hr)) deviceAdapter_ = renderAdapter;
  return hr;
}

void FrameSink::PreferAnotherAdapter(LUID failed) {
  ComPtr<IDXGIFactory4> factory;
  if (FAILED(CreateDXGIFactory2(0, IID_PPV_ARGS(&factory)))) return;
  ComPtr<IDXGIAdapter1> adapter;
  // The software renderer is always listed, last.
  for (UINT i = 0; SUCCEEDED(factory->EnumAdapters1(i, adapter.ReleaseAndGetAddressOf())); i++) {
    DXGI_ADAPTER_DESC1 desc;
    if (FAILED(adapter->GetDesc1(&desc)) || Same(desc.AdapterLuid, failed)) continue;
    IDARG_IN_ADAPTERSETRENDERADAPTER args{};
    args.PreferredRenderAdapter = desc.AdapterLuid;
    IddCxAdapterSetRenderAdapter(adapter_, &args);
    return;
  }
}

DWORD WINAPI FrameSink::Thread(void* self) {
  static_cast<FrameSink*>(self)->Run();
  return 0;
}

void FrameSink::Run() {
  DWORD taskIndex = 0;
  const HANDLE task = AvSetMmThreadCharacteristicsW(L"Distribution", &taskIndex);
  Consume();
  // Also after an error: deleting the swap chain is what makes Windows offer a new one.
  WdfObjectDelete(swapChain_);
  swapChain_ = nullptr;
  if (task) AvRevertMmThreadCharacteristics(task);
}

void FrameSink::Consume() {
  ComPtr<IDXGIDevice> dxgi;
  if (FAILED(device_.As(&dxgi))) return;
  IDARG_IN_SWAPCHAINSETDEVICE setDevice{};
  setDevice.pDevice = dxgi.Get();
  if (FAILED(IddCxSwapChainSetDevice(swapChain_, &setDevice))) return;

  const HANDLE waits[] = {stop_, frameReady_};
  // Looked at before every frame, so a monitor that never stops moving cannot delay the stop.
  while (WaitForSingleObject(stop_, 0) == WAIT_TIMEOUT) {
    IDARG_OUT_RELEASEANDACQUIREBUFFER frame{};
    HRESULT hr = IddCxSwapChainReleaseAndAcquireBuffer(swapChain_, &frame);
    if (hr == E_PENDING) {
      const DWORD wait = WaitForMultipleObjects(ARRAYSIZE(waits), waits, FALSE, kPollMs);
      if (wait == WAIT_OBJECT_0 || wait == WAIT_FAILED) return;
      continue;
    }
    if (FAILED(hr)) return;
    if (frame.MetaData.pSurface) frame.MetaData.pSurface->Release();
    frames_.fetch_add(1, std::memory_order_relaxed);
    hr = IddCxSwapChainFinishedProcessingFrame(swapChain_);
    if (FAILED(hr)) return;
  }
}

}  // namespace xrra
