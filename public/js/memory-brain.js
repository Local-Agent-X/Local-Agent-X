// Memory map — entrypoint. The agent's card and a map of what it remembers, in
// the Memory settings tab: one bubble per topic, sized by its memories.
// Implementation lives in ./memory-brain/; this file exposes the public
// window.MemoryBrain surface.

import { ensure } from './memory-brain/lifecycle.js';
import { openLearningInspector } from './memory-brain/inspector.js';

window.MemoryBrain = { ensure, openLearningInspector };
