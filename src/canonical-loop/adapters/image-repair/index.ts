/**
 * An image the provider refuses costs the image, never the turn, on every
 * provider wire.
 *
 * A request can carry an image the provider will not take: too large, too
 * many, a type or an encoding it cannot read, or a model that takes no images
 * at all. The provider refuses the whole request, and since the image stays
 * in history every later turn was refused the same way. Each adapter holds one
 * ImageRepair for its life. Per model call it opens the request; when the
 * provider refuses it for its images, the in-call retry seam
 * (transport-retry.ts) asks for a repair once, the request is changed in
 * place (repair-plan.ts: shrink, convert, or leave images out with a note to
 * the model), and the same model on the same provider is asked again. The
 * user is told in the chat what changed. What was changed is kept for the
 * adapter's life and applied to every later request, so within one op (the
 * adapter is registered per op) an image is not refused twice. op_messages
 * keeps the originals: only the wire request changes. So the next op of the
 * same chat starts from the originals: a refused image that is still in its
 * history costs that op one refused request and one repair, with its own
 * notice in the chat. Keeping the changes per session would spare that, at
 * the cost of holding re-encoded images across ops; not done.
 */
import type { ProviderErrorVerdict } from "../../../resilience-policy.js";
import { createLogger } from "../../../logger.js";
import type { RequestRepair } from "../transport-retry.js";
import type { WireImageLimits } from "./limits.js";
import type { ImageEdit, ImageLocator } from "./locators.js";
import { planImageRepair } from "./repair-plan.js";

export { IMAGE_LIMITS, imageWireForBaseURL, type ImageWire } from "./limits.js";
export { CHAT_IMAGES, TRANSPORT_IMAGES } from "./locators.js";

const logger = createLogger("canonical-loop.adapters.image-repair");

/** Earlier changes kept per adapter, by count and by the bytes they hold (a
 *  re-encoded image can be megabytes); the oldest go first past either. An
 *  edit let go is only made again: the next request that carries its image
 *  is refused and repaired once more. */
export interface RememberCaps { count: number; bytes: number }
const REMEMBER_CAPS: RememberCaps = { count: 200, bytes: 32 * 1024 * 1024 };

const sizeOf = (edit: ImageEdit): number => (edit.kind === "replace" ? edit.dataUrl.length : edit.note.length);

/** One model call's request: what to send now, and its one repair. */
export interface RepairableRequest<R> {
  current(): R;
  repair: RequestRepair;
}

export class ImageRepair<M> {
  private readonly edits = new Map<string, ImageEdit>();
  private bytes = 0;

  constructor(private readonly locator: ImageLocator<M>, private readonly limits: WireImageLimits, private readonly caps: RememberCaps = REMEMBER_CAPS) {}

  /** `req` with every earlier change applied, repaired at most once more.
   *  The call keeps its own copy of the changes, so letting the oldest go
   *  past the caps never undoes one this call is sending. */
  open<R extends { messages: M[] }>(req: R): RepairableRequest<R> {
    const original = req.messages;
    const applied = new Map(this.edits);
    const build = (): R => (applied.size > 0 ? { ...req, messages: this.locator.apply(original, applied) } : req);
    let current = build();
    let used = false;
    return {
      current: () => current,
      repair: async (verdict: ProviderErrorVerdict, message: string) => {
        if (used) return null;
        used = true;
        const plan = await planImageRepair(this.locator.images(original), applied, verdict, message, this.limits);
        if (!plan) return null;
        for (const [key, edit] of plan.edits) { applied.set(key, edit); this.remember(key, edit); }
        current = build();
        logger.warn(`[image-repair] ${verdict.category}: ${plan.summary}`);
        return plan.summary;
      },
    };
  }

  private remember(key: string, edit: ImageEdit): void {
    this.forget(key);
    this.edits.set(key, edit);
    this.bytes += sizeOf(edit);
    while (this.edits.size > 1 && (this.edits.size > this.caps.count || this.bytes > this.caps.bytes)) {
      this.forget(this.edits.keys().next().value as string);
    }
  }

  private forget(key: string): void {
    const edit = this.edits.get(key);
    if (!edit) return;
    this.bytes -= sizeOf(edit);
    this.edits.delete(key);
  }
}
