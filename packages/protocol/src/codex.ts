import { z } from 'zod';

const packet = {
  lane: z.enum(['rpc', 'executor']),
  data: z.string().max(131072),
  binary: z.boolean(),
  more: z.boolean(),
};
const dimensions = {
  cols: z.number().int().min(20).max(400),
  rows: z.number().int().min(5).max(160),
};
export const codexRequest = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('open'),
    cwd: z.string().min(1).max(4096),
    windows: z.boolean(),
    resume: z.string().min(1).optional(),
    // The language the client shows, for what the server says (codexdt 0.3.30 and later); else the catalogs' own.
    language: z.string().max(20).optional(),
    model: z.string().min(1).max(200).optional(),
  }),
  z.object({ action: z.literal('packet'), ...packet }),
  z.object({
    action: z.literal('terminal'),
    cwd: z.string().min(1).max(4096),
    windows: z.boolean(),
    resume: z.string().min(1).optional(),
    // The language the client shows, for what the server says (codexdt 0.3.30 and later); else the catalogs' own.
    language: z.string().max(20).optional(),
    yolo: z.boolean(),
    model: z.string().min(1).max(200).optional(),
    prompt: z.string().min(1).max(200000).optional(),
    ...dimensions,
  }),
  z.object({ action: z.literal('input'), text: z.string().max(8192) }),
  z.object({ action: z.literal('resize'), ...dimensions }),
  z.object({ action: z.literal('ack'), bytes: z.number().int().positive().max(65536) }),
  z.object({
    action: z.literal('native'),
    cwd: z.string().min(1).max(4096),
    windows: z.boolean(),
    resume: z.string().min(1).optional(),
    // The language the client shows, for what the server says (codexdt 0.3.30 and later); else the catalogs' own.
    language: z.string().max(20).optional(),
    yolo: z.boolean(),
  }),
  z.object({ action: z.literal('prompt'), text: z.string().trim().min(1).max(200000) }),
  z.object({
    action: z.literal('result'),
    id: z.string(),
    success: z.boolean(),
    text: z.string().max(200000),
  }),
]);

export const codexEvent = z.object({
  type: z.literal('codex'),
  ...z.object(packet).partial().shape,
  thread: z.string().optional(),
  action: z.enum([
    'native',
    'packet',
    'ready',
    'progress',
    'command',
    'done',
    'error',
    'screen',
    'exit',
    'interrupt',
  ]),
  id: z.string().optional(),
  text: z.string().optional(),
  message: z.string().optional(),
  command: z.string().optional(),
  bytes: z.number().int().positive().optional(),
  code: z.number().int().nullable().optional(),
});
