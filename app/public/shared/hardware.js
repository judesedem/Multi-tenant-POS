// US-1005: supported hardware. Shared by the app (Settings → Hardware), the
// public API and the local hardware helper, which matches connected USB
// devices against it by vendor id so supported devices need no setup.
export const SUPPORTED_HARDWARE = [
  { kind: 'printer', name: 'Epson TM-T20, TM-T82, TM-T88 and TM-m30 series', usb_vendors: ['04b8'], connections: ['USB', 'Ethernet', 'Wi-Fi'], paper_mm: 80, columns: 48, protocol: 'ESC/POS' },
  { kind: 'printer', name: 'Star TSP100, TSP650 and mC-Print3 (ESC/POS emulation)', usb_vendors: ['0519'], connections: ['USB', 'Ethernet'], paper_mm: 80, columns: 48, protocol: 'ESC/POS' },
  { kind: 'printer', name: 'Bixolon SRP-330 and SRP-350 series', usb_vendors: ['1504'], connections: ['USB', 'Ethernet'], paper_mm: 80, columns: 48, protocol: 'ESC/POS' },
  { kind: 'printer', name: 'Citizen CT-S310 and CT-E351', usb_vendors: ['1d90'], connections: ['USB', 'Ethernet'], paper_mm: 80, columns: 48, protocol: 'ESC/POS' },
  { kind: 'printer', name: 'Any ESC/POS network printer (raw TCP port 9100)', usb_vendors: [], connections: ['Ethernet', 'Wi-Fi'], paper_mm: 80, columns: 48, protocol: 'ESC/POS' },
  { kind: 'printer', name: '58 mm ESC/POS printers (generic USB printer class)', usb_vendors: [], connections: ['USB'], paper_mm: 58, columns: 32, protocol: 'ESC/POS' },
  { kind: 'drawer', name: 'Printer-driven cash drawers (RJ11/RJ12 kick port, 12–24 V): APG Vasario, Star CB-2002 and compatibles', usb_vendors: [], connections: ['Receipt printer'], protocol: 'ESC/POS drawer kick' },
  { kind: 'display', name: 'Epson DM-D110/DM-D210 and ESC/POS pole displays (2 lines × 20 characters)', usb_vendors: ['0403', '067b', '1a86'], connections: ['USB serial'], columns: 20, protocol: 'ESC/POS display' },
  { kind: 'display', name: 'Second screen: any monitor or tablet showing the helper\'s customer display page', usb_vendors: [], connections: ['HDMI', 'Wi-Fi'], protocol: 'Web page' },
  { kind: 'scanner', name: 'Zebra (Symbol), Honeywell, Datalogic and any USB or Bluetooth scanner in keyboard (HID) mode', usb_vendors: ['05e0', '0c2e', '05f9'], connections: ['USB', 'Bluetooth'], protocol: 'Keyboard input: no driver, codes arrive as typed text ending in Enter' },
];

/** The supported entry a USB vendor id belongs to, if any. */
export function matchUsb(vendorId, kind) {
  const v = String(vendorId || '').toLowerCase();
  return SUPPORTED_HARDWARE.find((h) => (!kind || h.kind === kind) && h.usb_vendors.includes(v)) || null;
}

export const HELPER_PORT = 9101;
export const HELPER_VERSION = '1.0.0';
