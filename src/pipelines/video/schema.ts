import { z } from 'zod';

/** POST /api/v1/videos/create body. */
export const VideoRequest = z.object({
  topic: z.string().min(10).max(2000),
  duration_seconds: z.number().int().min(5).max(300),
  aspect_ratio: z.enum(['16:9', '9:16', '1:1']).default('16:9'),
  model_id: z.string().nullish(),
  character_images: z.array(z.object({ name: z.string(), image_url: z.string() })).nullish(),
  first_frame_image_url: z.string().nullish(),
  webhook_url: z.string().nullish(),
  estimated_credit_cost: z.number().gt(0),
  credit_api_url: z.string().nullish(),
  credit_api_path: z.string().nullish(),
  destination_api_url: z.string().nullish(), // accepted for compatibility; never trusted (SSRF) — MAIN_API_BASE_URL is used
  destination_video_id: z.string().nullish(),
  idempotency_key: z.string().nullish(),
  dashboard_type: z.string().nullish(),
});

/** Script writer output. */
export const VideoScript = z.object({
  title: z.string(),
  total_duration_seconds: z.coerce.number().int(),
  narrative_overview: z.string(),
  scenes: z.array(z.object({ scene_number: z.coerce.number().int(), title: z.string(), narrative: z.string(), duration_seconds: z.coerce.number().int() }))
    .min(1, 'A video must have at least one scene.'),
});
/** Director output: style bible + per-scene prompts. */
export const DirectedVideo = z.object({
  title: z.string(),
  total_duration_seconds: z.coerce.number().int(),
  aspect_ratio: z.string(),
  style_bible: z.object({
    visual_style: z.string(), color_palette: z.string(), camera_style: z.string(), mood: z.string(),
    characters: z.array(z.object({ name: z.string(), visual_description: z.string() })).default([]),
    seed: z.coerce.number().int(),
  }),
  directed_scenes: z.array(z.object({
    scene_number: z.coerce.number().int(), title: z.string(), shot_type: z.string(), camera_movement: z.string(), mood: z.string(),
    narrative: z.string(), duration_seconds: z.coerce.number().int(), visual_prompt: z.string(),
    characters_in_scene: z.array(z.string()).default([]),
  })).min(1, 'Directed video contains no scenes.'),
});
