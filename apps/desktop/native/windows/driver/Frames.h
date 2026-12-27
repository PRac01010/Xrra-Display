// SPDX-License-Identifier: MIT
#pragma once

#include "Platform.h"

#include <stdint.h>

#include <atomic>

namespace xrra {

// Takes frames from Windows and hands them straight back. Somebody has to: the desktop compositor only
// keeps drawing a monitor whose frames are consumed. The picture itself is captured by the app through
// the normal screen capture API, so no pixel ever leaves the graphics card here.
class FrameSink {
 public:
  explicit FrameSink(IDDCX_ADAPTER adapter) : adapter_(adapter) {}
  ~FrameSink() { Stop(); }
  FrameSink(const FrameSink&) = delete;
  FrameSink& operator=(const FrameSink&) = delete;

  // Owns the swap chain when it returns success, as EvtIddCxMonitorAssignSwapChain requires.
  NTSTATUS Start(const IDARG_IN_SETSWAPCHAIN& args);
  void Stop();

  uint64_t Frames() const { return frames_.load(std::memory_order_relaxed); }
  uint32_t SwapChains() const { return swapChains_.load(std::memory_order_relaxed); }

 private:
  HRESULT OpenDevice(LUID renderAdapter);
  void PreferAnotherAdapter(LUID failed);
  void Run();
  void Consume();
  static DWORD WINAPI Thread(void* self);

  const IDDCX_ADAPTER adapter_;
  Microsoft::WRL::ComPtr<ID3D11Device> device_;
  LUID deviceAdapter_{};
  int failures_ = 0;

  IDDCX_SWAPCHAIN swapChain_ = nullptr;
  HANDLE frameReady_ = nullptr;
  HANDLE stop_ = nullptr;
  HANDLE thread_ = nullptr;

  std::atomic<uint64_t> frames_ = 0;
  std::atomic<uint32_t> swapChains_ = 0;
};

}  // namespace xrra
