import { z } from 'zod';

const packet = {
  lane: z.enum(['rpc', 'executor']),
  data: z.string().max(131072),
  binary: z.boolean(),
  more: z.boolean(),
};
export const codexRequest = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('open'),
    cwd: z.string().min(1).max(4096),
    windows: z.boolean(),
    resume: z.string().min(1).optional(),
  }),
  z.object({ action: z.literal('packet'), ...packet }),
  z.object({
    action: z.literal('native'),
    cwd: z.string().min(1).max(4096),
    windows: z.boolean(),
    resume: z.string().min(1).optional(),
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
  action: z.enum(['native', 'packet', 'ready', 'progress', 'command', 'done', 'error']),
  id: z.string().optional(),
  text: z.string().optional(),
  message: z.string().optional(),
  command: z.string().optional(),
});
