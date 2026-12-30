import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { attachBoundedLineReader } from "../primitives.js";

it("counts bytes across split UTF-8 frames and stops permanently on overflow", () => {
	const input = new PassThrough();
	const lines: string[] = [];
	const overflow = vi.fn();
	const close = attachBoundedLineReader(input, 3, b => lines.push(b.toString()), overflow);
	const bytes = Buffer.from("€\na\nb");
	input.write(bytes.subarray(0, 1));
	input.write(bytes.subarray(1));
	input.write("123\nignored\n");
	input.end("c\n");
	close();
	expect(lines).toEqual(["€", "a"]);
	expect(overflow).toHaveBeenCalledTimes(1);
	expect(input.listenerCount("data")).toBe(0);
});

it("stops mid-chunk and wipes private frame storage on close", () => {
	const input = new PassThrough();
	const frames: Buffer[] = [];
	const close = attachBoundedLineReader(input, 5, frame => {
		frames.push(frame);
		close();
	}, () => { throw new Error("unexpected overflow"); }, {zeroOnClose: true});
	input.end("abc\ndef\n");
	expect(frames).toEqual([Buffer.alloc(3)]);
});
