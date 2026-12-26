// SPDX-License-Identifier: MIT
#pragma once

#include <stdint.h>
#include <string.h>

namespace xrra {

inline constexpr size_t kEdidSize = 128;
using Edid = uint8_t[kEdidSize];

inline uint32_t EdidId(const uint8_t* edid) {
  return edid[12] | edid[13] << 8 | edid[14] << 16 | static_cast<uint32_t>(edid[15]) << 24;
}

// Windows keys a monitor's saved position, scale and orientation on its EDID, so nothing in here may
// depend on the current mode. The real modes are reported by the driver callbacks; the timing below
// only satisfies the format.
inline void BuildEdid(uint32_t id, const char* name, size_t nameSize, Edid& edid) {
  static constexpr uint8_t kTemplate[kEdidSize] = {
      0x00, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0x00,
      0x62, 0x41,              // manufacturer "XRA"
      0x01, 0x00,              // product
      0x00, 0x00, 0x00, 0x00,  // serial: the monitor id
      0x01, 0x24,              // week 1 of 2026
      0x01, 0x04,              // EDID 1.4
      0xA0,                    // digital, 8 bits per colour
      0x00, 0x00,              // physical size unknown: Windows then recommends 100 %
      0x78,                    // gamma 2.2
      0x06,                    // sRGB, first timing is preferred
      0xEE, 0x91, 0xA3, 0x54, 0x4C, 0x99, 0x26, 0x0F, 0x50, 0x54,  // sRGB primaries
      0x00, 0x00, 0x00,                                            // no established timings
      0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01,
      // 1920x1080 at 60 Hz
      0x02, 0x3A, 0x80, 0x18, 0x71, 0x38, 0x2D, 0x40, 0x58, 0x2C, 0x45, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x1E,
      // name
      0x00, 0x00, 0x00, 0xFC, 0x00, 0x20, 0x20, 0x20, 0x20, 0x20, 0x20, 0x20, 0x20, 0x20, 0x20, 0x20, 0x20, 0x20,
      // unused descriptors
      0x00, 0x00, 0x00, 0x10, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x10, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      0x00, 0x00};
  memcpy(edid, kTemplate, kEdidSize);
  for (int i = 0; i < 4; i++) edid[12 + i] = static_cast<uint8_t>(id >> (8 * i));

  constexpr size_t kName = 77;
  constexpr size_t kNameSize = 13;
  size_t length = 0;
  while (length < nameSize && length < kNameSize && name[length] != '\0') {
    const char c = name[length];
    edid[kName + length++] = static_cast<uint8_t>(c >= 0x20 && c < 0x7F ? c : '?');
  }
  if (length < kNameSize) edid[kName + length] = 0x0A;

  uint8_t sum = 0;
  for (size_t i = 0; i < kEdidSize - 1; i++) sum = static_cast<uint8_t>(sum + edid[i]);
  edid[kEdidSize - 1] = static_cast<uint8_t>(0x100 - sum);
}

}  // namespace xrra
