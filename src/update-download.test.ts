// A dropped connection mid-download made fetch throw a bare "terminated",
// which was all the update screen and update-health said (539c3b99, 2026-12).
import { describe, it, expect } from "vitest";
import { fetchUpdateBytes, type UpdateGet } from "./update-download.js";

const body = (text: string, status = 200) => new Response(text, { status });
const dropped = () => Promise.reject(new TypeError("terminated"));

function gets(...answers: Array<() => Promise<Response>>): { get: UpdateGet; calls: () => number } {
  let n = 0;
  return { get: () => answers[Math.min(n++, answers.length - 1)](), calls: () => n };
}

describe("fetchUpdateBytes", () => {
  it("reads the body once more after a dropped connection", async () => {
    const g = gets(dropped, async () => body("bytes"));
    const got = await fetchUpdateBytes(g.get, "https://x/a.tar.gz", "update 539c3b9", 0);
    expect(got).toMatchObject({ ok: true, status: 200 });
    expect(got.bytes.toString()).toBe("bytes");
    expect(g.calls()).toBe(2);
  });

  it("says in words that the download was cut off when it drops twice", async () => {
    const g = gets(dropped, dropped);
    await expect(fetchUpdateBytes(g.get, "https://x/a.tar.gz", "update 539c3b9", 0))
      .rejects.toThrow(/The download of update 539c3b9 was interrupted twice \(the connection dropped: terminated\)\. Nothing was installed/);
    expect(g.calls()).toBe(2);
  });

  it("returns an HTTP error to the caller without trying again", async () => {
    const g = gets(async () => body("no", 404));
    expect(await fetchUpdateBytes(g.get, "https://x/a.tar.gz", "update 539c3b9", 0)).toMatchObject({ ok: false, status: 404 });
    expect(g.calls()).toBe(1);
  });
});
