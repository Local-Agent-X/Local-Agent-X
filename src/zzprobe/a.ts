import { request, STATUS_CODES } from "node:http";
import type { IncomingMessage } from "http";
import WebSocket from "ws";
export const x = require("fs");
export const y = () => fetch("https://x");
export const z = (fetch: (u: string) => void) => fetch("x");
export const t = (m: IncomingMessage) => [m, request, STATUS_CODES, WebSocket];
