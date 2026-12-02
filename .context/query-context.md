# SigMap Query Context
Generated: 2026-10-15T11:38:07.678Z

## app/schemas/video.py
```
class VideoAspectRatio(str, Enum)  :19-22
class CharacterDescription(BaseModel) {name*, visual_description*}  :29-31
class CharacterImage(BaseModel) {name?, image_url?}  :34-47
class StyleBible(BaseModel) {visual_style*, color_palette*, camera_style*, mood*, characters?, seed*}  :50-56
class SceneOutline(BaseModel) {scene_number*, title*, narrative*, duration_seconds*}  :63-67
class SceneDirection(BaseModel) {scene_number*, title*, shot_type*, camera_movement*, mood*, narrative*}  :74-86
class VideoScript(BaseModel) {title*, total_duration_seconds*, narrative_overview*, scenes*}  :93-104
class DirectedVideo(BaseModel) {title*, total_duration_seconds*, aspect_ratio*, style_bible*, directed_scenes*}  :111-116
class GeneratedClip(BaseModel) {scene_number*, title*, duration_seconds*, generation_id*, s3_url*, visual_prompt*}  :123-129
class GeneratedVideo(BaseModel) {title*, total_duration_seconds*, aspect_ratio*, script*, style_bible*, clips*}  :136-144
class VideoJobRequest(BaseModel) {topic?, duration_seconds?, aspect_ratio?, model_id?, character_images?}  :151-256
class VideoJobResponse(BaseModel) {job_id*, status*, message*}  :259-262
```

## app/services/webhook.py
```
class AuthExpiredError(RuntimeError)  :36-42
def send_webhook_sync(webhook_url: str, payload: Dict[str, Any]) → bool  :49-63  # Sync variant — use inside Celery worker tasks
def patch_course_ai_job_id(base_url: str, destination_course_id: str, job_id: str, access_token: str?, refresh_token: str?) → bool  :214-219  # Immediately after a job is created, write aiJobID back onto
def patch_video_ai_job_id(base_url: str, destination_video_id: str, job_id: str, access_token: str?, refresh_token: str?) → bool  :253-258  # Immediately after a video job is created, write aiJobID back
def push_module(base_url: str, remote_course_id: str, module: Dict[str, Any], api_key: str?) → str|None  :320-324  # Step 2 — called as soon as each module is generated (in para
def push_quizzes(base_url: str, remote_module_id: str, quizzes: List[Dict[str, Any]], api_key: str?) → bool  :351-355  # Step 3 — called right after push_module()
def push_flashcards(base_url: str, remote_module_id: str, flashcards: List[Dict[str, Any]], api_key: str?) → bool  :372-376  # Step 4 — called right after push_quizzes()
def push_full_course(base_url: str, destination_course_id: str, course_data: Dict[str, Any], access_token: str?, refresh_token: str?) → bool  :397-402
def update_video_status(base_url: str, destination_video_id: str, ai_job_status: str, access_token: str?, refresh_token: str?, progress: str?) → bool  :638-644  # Update only the aiStatus (and optional progress string) on t
def push_video_result(base_url: str, destination_video_id: str, video_data: Dict[str, Any], access_token: str?, refresh_token: str?) → bool  :680-685
```

## app/services/openrouter_client.py
```
def submit_video_generation(prompt: str, duration_seconds: int, seed: int?, aspect_ratio: str, model: str?, image_url: str?, reference_image_url: str?) → tuple[str, str]  :56-63
def poll_video_generation(polling_url: str, timeout_seconds: int) → str  :149-151  # Poll *polling_url* (returned by submit_video_generation) unt
```

## .github/copilot-instructions.md
```
h2 Auto-generated signatures
h1 Code signatures
h2 SigMap commands
h2 deps
h2 versions (installed direct deps)
h2 changes (last 10 commits — 2 days ago)
h2 app
h3 app/agents/director.py
h3 app/agents/executor.py
h3 app/agents/parse_pdf.py
h3 app/agents/persist.py
h3 app/agents/planner.py
h3 app/agents/state.py
h3 app/agents/utils.py
h3 app/agents/video_creator.py
h3 app/agents/video_state.py
h3 app/config.py
h3 app/request_id.py
h3 app/schemas/job.py
h3 app/schemas/video.py
```

## app/workers/video_tasks.py
```
def process_video_creation(self: Task, job_id: str, topic: str, duration_seconds: int, aspect_ratio: str, model_id: str?, webhook_url: str?, request_id: str?, access_token: str?, refresh_token: str?, destination_api_url: str?, destination_video_id: str?, character_images: list?, first_frame_image_url: str?) → dict  :49-63  # Background task: build the video-creation graph and invoke i
```
