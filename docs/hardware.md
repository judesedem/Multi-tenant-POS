# Till hardware (US-1005)

TillCloud runs in the browser. Receipt printers, cash drawers and customer displays are driven by the **TillCloud hardware helper**: a small local app on the till's computer. Barcode scanners need nothing.

## Set up a till

1. Plug in the hardware.
2. Install Node.js 18 or later.
3. Open Settings → Hardware and download the helper.
4. Run `node tillcloud-helper.mjs`, and add it to the computer's start-up programs.

The helper finds supported devices by itself, and Settings → Hardware lists what it found:
- USB printers, by USB vendor id.
- USB serial pole displays.
- Scanners.
- Network printers on port 9100 of the local network.

**Test print** prints a page that shows the printer model, its paper width and a character check. **Open cash drawer** and **Test customer display** check the other devices.

From then on, the till:
- prints receipts straight to the printer, with no print dialog (automatically after each sale if chosen);
- opens the drawer for cash sales;
- shows the last item and the total on the customer display.

## Supported hardware

The list lives in `app/public/shared/hardware.js` and appears in Settings → Hardware (and at `GET /api/public/hardware`):
- ESC/POS receipt printers from Epson, Star, Bixolon and Citizen (USB or network), and any ESC/POS network printer or 58 mm USB printer.
- Printer-driven cash drawers.
- ESC/POS pole displays, or any second screen showing the helper's display page.
- Scanners in keyboard mode.

The helper can still use devices that are not on the list, and flags them as unlisted. Add them in `~/.tillcloud-helper.json` if they are not found by themselves.

## Security

- The helper listens on `127.0.0.1` only.
- It answers only the TillCloud web app's origin, which is written into the download.
- Writes (print, drawer, display) need that origin, so no other website can use the hardware.
- Device paths never leave the computer.
- Each till reports its helper version and devices, which appear on the Registers page for support.

## Without the helper

Receipts print through the browser's print dialog, as before.
