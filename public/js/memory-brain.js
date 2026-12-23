// Memory map — entrypoint. The agent's card and a map of what it remembers, in
// the Memory settings tab: a turning brain with one glowing
// ball of dots per topic, one dot per memory.
// Implementation lives in ./memory-brain/; this file exposes the public
// window.MemoryBrain surface.

import { ensure } from './memory-brain/lifecycle.js';
import { openLearningInspector } from './memory-brain/inspector.js';

window.MemoryBrain = { ensure, openLearningInspector };
