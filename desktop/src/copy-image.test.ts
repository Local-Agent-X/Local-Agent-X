// "Copy image" on a picture in the chat puts the picture under the pointer on
// the clipboard. The page reports the pointer in its own pixels; the renderer
// is asked in window pixels, which differ once the page is zoomed.
import { describe, expect, it, vi } from "vitest";

import { copyImageAt } from "./copy-image";

function page(zoom: number) {
	return { copyImageAt: vi.fn(), getZoomFactor: () => zoom };
}

describe("copyImageAt", () => {
	it("copies the image at the pointer", () => {
		const sender = page(1);
		expect(copyImageAt(sender, 640, 480)).toBe(true);
		expect(sender.copyImageAt).toHaveBeenCalledWith(640, 480);
	});

	it("finds the same picture when the page is zoomed", () => {
		const zoomedIn = page(1.25);
		copyImageAt(zoomedIn, 400, 300.4);
		expect(zoomedIn.copyImageAt).toHaveBeenCalledWith(500, 376);
		const zoomedOut = page(0.8);
		copyImageAt(zoomedOut, 400, 300);
		expect(zoomedOut.copyImageAt).toHaveBeenCalledWith(320, 240);
	});

	it("copies nothing for a point that is not a place on the page", () => {
		const sender = page(1);
		for (const [x, y] of [[NaN, 10], [10, Infinity], [-1, 10], ["10", 10], [undefined, undefined], [{}, 4]] as Array<[unknown, unknown]>) {
			expect(copyImageAt(sender, x, y)).toBe(false);
		}
		expect(sender.copyImageAt).not.toHaveBeenCalled();
	});
});
