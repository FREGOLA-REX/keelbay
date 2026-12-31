import { language, type Language } from "./locale.js";
import { chinese } from "./locales/zh-CN.js";

export type BilingualErrorMessage = {
  readonly zh: string;
  readonly en: string;
};

/**
 * Single authoritative bilingual dictionary for backend & daemon error codes (`W6-DEFECT-01`).
 * Keeping `zh` and `en` paired per key enforces 100% bilingual parity at compile time and
 * prevents future drift between Chinese and English toast surfaces.
 */
export const CODE_MESSAGES: Readonly<Record<string, BilingualErrorMessage>> = {
  // ── Session, Pairing, Identity & Origin Security ──
  owner_required: {
    zh: "当前浏览器连接已失效，请重新输入一次性配对码。",
    en: "This browser session is disconnected. Enter a one-time pairing code.",
  },
  local_owner_required: {
    zh: "需要本机所有者授权后方可操作。",
    en: "Local owner authorization is required for this action.",
  },
  local_origin_required: {
    zh: "请求来源校验失败，请在本地 Keelbay 页面重试。",
    en: "Origin verification failed. Retry from the local Keelbay page.",
  },
  invalid_or_expired_code: {
    zh: "配对码无效或已过期，请重新运行配对命令。",
    en: "The code is invalid or expired. Run the pairing command again.",
  },
  pairing_unavailable: {
    zh: "当前无法完成配对，请重新生成配对码后再试。",
    en: "Pairing is currently unavailable. Generate a new code and try again.",
  },
  already_paired: {
    zh: "该会话已完成配对，无需重复操作。",
    en: "This session is already paired.",
  },
  identity_required: {
    zh: "缺少有效会话身份，请刷新后重试。",
    en: "A valid session identity is required. Refresh and try again.",
  },
  identity_unavailable: {
    zh: "身份校验服务当前不可用，请稍后重试。",
    en: "Identity verification is currently unavailable. Try again later.",
  },
  invalid_identity: {
    zh: "会话身份信息无效，请核对后重试。",
    en: "Invalid session identity. Check your settings and try again.",
  },
  local_credential_required: {
    zh: "缺少有效的本地会话凭据，请重新连接。",
    en: "A valid local session credential is required. Reconnect and try again.",
  },
  native_identity_unverified: {
    zh: "宿主原生身份尚未核验，请先确认会话绑定。",
    en: "The native host identity is not verified yet. Confirm the session binding first.",
  },
  native_result_not_authorized: {
    zh: "该原生回执未获当前工作授权，已被拦截。",
    en: "This native result is not authorized for the active work and was blocked.",
  },
  native_source_changed: {
    zh: "原生会话来源已变化，请刷新后再试。",
    en: "The native session source changed. Refresh and try again.",
  },
  native_turn_unavailable: {
    zh: "当前原生轮次不可用或已结束。",
    en: "The native turn is unavailable or has already ended.",
  },
  ambiguous_session_id: {
    zh: "会话标识存在歧义，请明确指定目标会话。",
    en: "The session identifier is ambiguous. Specify the exact target session.",
  },
  session_already_registered: {
    zh: "该会话已注册，请直接选择现有会话。",
    en: "This session is already registered. Select the existing session instead.",
  },
  session_access_changed: {
    zh: "会话访问权限已变更，请刷新后核对。",
    en: "Session access permissions changed. Refresh to review.",
  },
  invalid_session_metadata: {
    zh: "会话元数据格式无效，请检查后重试。",
    en: "Session metadata is invalid. Check the input and try again.",
  },
  host_controls_execution: {
    zh: "该会话的执行状态由宿主进程直接托管，无法手动改写。",
    en: "Execution state for this session is managed directly by its host.",
  },
  unsupported_adapter: {
    zh: "当前适配器类型暂不支持此操作。",
    en: "This action is not supported by the current adapter.",
  },
  turn_expired: {
    zh: "当前执行轮次已过期，请重新发起。",
    en: "This execution turn has expired. Start a new turn and try again.",
  },
  turn_consent_changed: {
    zh: "本轮授权范围已变更，请重新核对。",
    en: "Consent for this turn changed. Review permissions and try again.",
  },
  turn_assignment_required: {
    zh: "当前操作需要有效的轮次指派记录。",
    en: "An active turn assignment is required for this operation.",
  },
  reader_name_required: {
    zh: "请为外部只读读者填写清晰的名称。",
    en: "Please enter a display name for the external reader.",
  },

  // ── Room, Audience, Trust Boundary & Project Scope ──
  room_audience_changed: {
    zh: "房间成员或可见范围已变化，请核对后再发送。",
    en: "The room audience changed. Review members before sending.",
  },
  external_reader_present: {
    zh: "房内存在外部只读读者，无法切换为个人协同空间。",
    en: "An external reader is in this room, so it cannot switch to Personal team.",
  },
  cross_room_share_present: {
    zh: "当前存在跨房间共享授权，无法切换该信任边界。",
    en: "Cross-room context shares are active, so this trust boundary cannot be switched.",
  },
  custom_access_present: {
    zh: "房内存在自定义权限配置，请先调整成员权限。",
    en: "Custom member access overrides are present. Review permissions first.",
  },
  room_not_found: {
    zh: "未找到目标房间，请刷新列表后重试。",
    en: "The requested room could not be found. Refresh and try again.",
  },
  room_paused: {
    zh: "当前房间已暂停协作，恢复后再执行此操作。",
    en: "This room is paused. Resume the room before continuing.",
  },
  room_required: {
    zh: "请先选择目标房间。",
    en: "Please select a target room first.",
  },
  room_mismatch: {
    zh: "目标对象不属于当前房间，请刷新核对。",
    en: "The target item does not belong to this room. Refresh and verify.",
  },
  reply_room_mismatch: {
    zh: "回复目标与当前房间不一致，已取消发送。",
    en: "The reply target belongs to a different room.",
  },
  direct_room_required: {
    zh: "此操作仅限私聊会话中使用。",
    en: "This action is only available in direct conversations.",
  },
  not_active_member: {
    zh: "该会话当前不是此房间的活跃成员。",
    en: "This session is not an active member of the room.",
  },
  unauthorized_member: {
    zh: "该成员未被授权访问此内容。",
    en: "This member is not authorized to access this content.",
  },
  unauthorized_read: {
    zh: "当前会话无权读取目标原件。",
    en: "This session is not authorized to read the requested original.",
  },
  wrong_room: {
    zh: "目标房间与当前上下文不匹配。",
    en: "The target room does not match the current context.",
  },
  wrong_assignee: {
    zh: "当前操作者与步骤指派成员不一致。",
    en: "Only the assigned seat can perform this step action.",
  },
  wrong_role: {
    zh: "当前角色不符合该操作要求。",
    en: "This action is not permitted for the current role.",
  },
  project_binding_changed: {
    zh: "所属项目绑定已变更，请刷新后重试。",
    en: "Project binding changed. Refresh and try again.",
  },
  project_boundary: {
    zh: "目标内容超出当前项目安全边界，操作已拦截。",
    en: "This action crosses the current project boundary and was blocked.",
  },
  project_owner_required: {
    zh: "需要项目所有者权限才能执行此变更。",
    en: "Project owner permission is required for this change.",
  },
  project_unavailable: {
    zh: "目标项目当前不可访问。",
    en: "The requested project is currently unavailable.",
  },
  trust_policy_not_found: {
    zh: "未找到对应的项目信任策略。",
    en: "No trust policy was found for this project.",
  },
  source_not_in_project: {
    zh: "所选来源不属于当前项目。",
    en: "The selected source does not belong to this project.",
  },
  permission_changed: {
    zh: "权限设置已变更，请刷新后核对。",
    en: "Permissions changed. Refresh to review.",
  },
  purpose_denied: {
    zh: "当前角色无权执行此操作。",
    en: "You do not have permission for this action.",
  },
  grant_denied: {
    zh: "上下文授权被拒绝，请核对访问边界。",
    en: "Context grant was denied. Review the access boundary and try again.",
  },
  incompatible_access_choose_another_session: {
    zh: "该会话的访问边界不兼容，请选择其他合适会话。",
    en: "This session has incompatible access boundaries. Choose another session.",
  },
  conflicting_recipients: {
    zh: "接收成员存在冲突，请重新确认发送对象。",
    en: "Recipients conflict with the room policy. Review recipients and try again.",
  },
  duplicate_risk_confirmation_required: {
    zh: "存在重复投递风险，请确认后再继续。",
    en: "Duplicate delivery risk detected. Confirm before proceeding.",
  },
  refresh_room_access: {
    zh: "房间访问权限已更新，请刷新后重试。",
    en: "Room access changed. Refresh and try again.",
  },
  refresh_required: {
    zh: "页面状态已过时，请刷新后重试。",
    en: "Workspace state is out of date. Refresh and try again.",
  },

  // ── Work, Plan, Review, Clarification, Release & Acceptance ──
  reassignment_changed: {
    zh: "步骤或接收成员已变化，请刷新后再改派。",
    en: "The assignment or recipient changed. Refresh before reassigning.",
  },
  already_accepted: {
    zh: "该工作已完成验收，无法再修改。",
    en: "This work is already accepted.",
  },
  cancelled: {
    zh: "该工作已取消，无法继续提交。",
    en: "This work was cancelled.",
  },
  work_cancelled: {
    zh: "该工作已取消，无法继续操作。",
    en: "This work was cancelled and can no longer be modified.",
  },
  work_revoked: {
    zh: "该工作的相关授权已被撤回，请刷新核对最新状态。",
    en: "Authorization for this work was revoked. Refresh to review its current status.",
  },
  work_unavailable: {
    zh: "目标工作当前不可访问或已被移除。",
    en: "The requested work is currently unavailable.",
  },
  work_required: {
    zh: "请先选择具体的工作项。",
    en: "Please select a work item first.",
  },
  work_scope_required: {
    zh: "请先指定工作作用域。",
    en: "A valid work scope is required for this action.",
  },
  work_evidence_changed: {
    zh: "工作交付证据已变化，请刷新后重新核对。",
    en: "Work evidence changed. Refresh and review before continuing.",
  },
  stale_input: {
    zh: "引用的上游原件版本已过期，请刷新后重新核对。",
    en: "The referenced upstream original is stale. Refresh before continuing.",
  },
  input_changed: {
    zh: "上游输入内容已更新，请重新阅读后再提交。",
    en: "Upstream inputs changed. Review the latest originals before submitting.",
  },
  missing_input: {
    zh: "缺少必需的上游输入或未获放行授权。",
    en: "Required upstream input is missing or not yet released.",
  },
  original_not_read: {
    zh: "请先完整打开并阅读相关原件后，再执行复核或验收。",
    en: "Open and read every required original completely before reviewing or accepting.",
  },
  original_changed: {
    zh: "目标原件内容已发生变化，请重新打开核对。",
    en: "The original content changed. Reopen and review it before continuing.",
  },
  unknown_original: {
    zh: "未找到对应的原件引用，请刷新核对。",
    en: "The referenced original could not be found. Refresh and try again.",
  },
  incomplete_originals: {
    zh: "尚有必读原件未完整阅读，请先阅毕后再继续。",
    en: "Some required originals have not been fully read yet.",
  },
  required_original_incomplete: {
    zh: "必需原件尚未完整读完，请先打开全部页后再试。",
    en: "A required original has not been read completely yet.",
  },
  input_review_required: {
    zh: "请先完成独立复核结论后再提交。",
    en: "Complete the independent input review before submitting.",
  },
  review_downgrade: {
    zh: "无法降低既有独立复核或盲审要求。",
    en: "Existing independent or blind review requirements cannot be downgraded.",
  },
  downgrade_fenced: {
    zh: "已拦截安全降级操作，无法放宽既有审核约束。",
    en: "Security downgrade blocked. Existing review constraints cannot be weakened.",
  },
  completion_policy_downgrade: {
    zh: "不能降低当前工作的验收策略级别。",
    en: "The work acceptance policy cannot be downgraded.",
  },
  independent_reviewer_required: {
    zh: "独立复核席位必须与交付作者身份分离。",
    en: "The independent reviewer must be a separate seat from the author.",
  },
  independent_review_required: {
    zh: "该步骤需要独立复核确认后才能推进。",
    en: "An independent review confirmation is required before proceeding.",
  },
  blind_draft_required: {
    zh: "盲审模式下需先提交独立草稿结论。",
    en: "An independent draft conclusion is required in blind review mode.",
  },
  blind_original_required: {
    zh: "盲审校验需要完整的原始证据。",
    en: "Complete original evidence is required for blind review.",
  },
  blind_owner_required: {
    zh: "盲审设置需由所有者确认。",
    en: "Owner authorization is required for blind review controls.",
  },
  blind_review_required: {
    zh: "该工作已启用盲审约束，请按盲审流程提交。",
    en: "Blind review is required for this work.",
  },
  review_identity_unavailable: {
    zh: "复核席位身份当前不可用，请刷新核对。",
    en: "The review seat identity is currently unavailable.",
  },
  review_incomplete: {
    zh: "复核结论尚未完整，请补齐核验依据后再提交。",
    en: "The review is incomplete. Provide full verification evidence before submitting.",
  },
  inconsistent_review: {
    zh: "复核结论与提交证据存在冲突，请重新核对。",
    en: "The review verdict conflicts with the submitted evidence. Review and try again.",
  },
  unresolved_change_request: {
    zh: "仍有未解决的修改意见，请先完成返工后再验收。",
    en: "Unresolved change requests remain. Address them before accepting.",
  },
  acceptance_denied: {
    zh: "当前身份无权验收该工作。",
    en: "You do not have permission to accept this work.",
  },
  acceptance_unavailable: {
    zh: "当前工作尚未达到可验收状态。",
    en: "This work is not ready for acceptance yet.",
  },
  accepted_output_unavailable: {
    zh: "已验收的交付产物当前不可访问。",
    en: "The accepted deliverable output is currently unavailable.",
  },
  owner_acceptance_required: {
    zh: "该工作需要所有者本人确认验收。",
    en: "Owner confirmation is required to accept this work.",
  },
  owner_confirmation_required: {
    zh: "该操作需要所有者明确确认。",
    en: "Explicit owner confirmation is required for this action.",
  },
  owner_release_required: {
    zh: "该步骤输出需经所有者审阅放行后方可传递给下游。",
    en: "Owner review and release are required before passing this output downstream.",
  },
  release_approval_required: {
    zh: "下游交付前需要所有者放行批准。",
    en: "Release approval from the owner is required before proceeding.",
  },
  release_audience_denied: {
    zh: "目标接收方不在允许的放行范围内。",
    en: "The target recipient is outside the permitted release audience.",
  },
  release_cycle: {
    zh: "检测到放行依赖环，请检查步骤顺序。",
    en: "A circular release dependency was detected. Check step ordering.",
  },
  release_unavailable: {
    zh: "目标放行记录当前不可用。",
    en: "The requested release record is unavailable.",
  },
  stale_selection_read_work_get: {
    zh: "验收所选版本已过期，请刷新查看最新交付后再确认。",
    en: "Your acceptance selection is stale. Refresh the latest deliverables and try again.",
  },
  submission_selection_stale: {
    zh: "当前提交所引用的交付版本已过期，请刷新核对。",
    en: "The selected submission version is stale. Refresh and review again.",
  },
  uncertain_submission: {
    zh: "提交状态尚未确认，请先核对最新交付记录后再决定是否重试。",
    en: "The submission outcome is uncertain. Check the latest record before retrying.",
  },
  insufficient_evidence: {
    zh: "交付证据尚不完整，请待全部必需步骤完成后再验收。",
    en: "Deliverable evidence is incomplete. Wait until all required steps finish.",
  },
  attempt_still_active: {
    zh: "当前步骤仍有正在执行的尝试，请等待完成或先中止。",
    en: "An attempt is still active for this step. Wait for it to finish or cancel it first.",
  },
  attempt_conflict: {
    zh: "步骤尝试状态已冲突，请刷新后重试。",
    en: "The step attempt is in a conflicting state. Refresh and try again.",
  },
  attempt_budget_exhausted: {
    zh: "已达到该工作的最大尝试次数上限。",
    en: "The attempt budget for this work has been exhausted.",
  },
  attempt_limit_reached: {
    zh: "已达到最大重试次数限制，请人工介入核查。",
    en: "The retry attempt limit has been reached. Review before continuing.",
  },
  stale_attempt: {
    zh: "目标尝试版本已过期，请刷新查看最新尝试。",
    en: "This attempt is stale. Refresh to inspect the latest attempt.",
  },
  stale_revision: {
    zh: "数据版本已更新，请刷新页面后重试。",
    en: "The record was updated elsewhere. Refresh and try again.",
  },
  stale_cursor: {
    zh: "同步游标已过期，正在重新拉取最新状态。",
    en: "Sync cursor expired. Reloading the latest workspace state.",
  },
  correction_changed: {
    zh: "返工依据已变化，请刷新后再派发。",
    en: "Correction context changed. Refresh before dispatching.",
  },
  automatic_dispatch_denied: {
    zh: "当前权限不允许自动派发下游步骤，请手动审阅放行。",
    en: "Automatic dispatch is not permitted here. Review and release manually.",
  },
  delegation_not_granted: {
    zh: "当前会话未获委派协作权限。",
    en: "Delegation permission has not been granted to this session.",
  },
  cannot_delegate_to_self: {
    zh: "不能将委派权限授予自己。",
    en: "You cannot delegate permissions to yourself.",
  },
  dependency_cycle: {
    zh: "步骤依赖存在循环，请修正执行图后再保存。",
    en: "Step dependencies form a cycle. Fix the execution graph and try again.",
  },
  plan_unchanged: {
    zh: "工作计划未发生变更。",
    en: "The work plan has no changes.",
  },
  preview_changed: {
    zh: "授权预览内容已变化，请重新预览后确认。",
    en: "The authorization preview changed. Preview again before confirming.",
  },
  question_unavailable: {
    zh: "该澄清卡片已关闭或不可再回复。",
    en: "This clarification question is no longer available.",
  },
  feedback_unavailable: {
    zh: "该反馈记录当前不可访问。",
    en: "This feedback entry is currently unavailable.",
  },
  delivery_unavailable: {
    zh: "目标投递记录当前不可用。",
    en: "The requested delivery is unavailable.",
  },
  delivery_content_unavailable: {
    zh: "该投递对应的正文内容当前不可访问。",
    en: "The content for this delivery is currently unavailable.",
  },
  upstream_delivery_required: {
    zh: "请等待上游步骤交付后再继续。",
    en: "Wait for the upstream step to deliver before continuing.",
  },
  not_active: {
    zh: "当前目标不处于活跃状态。",
    en: "The target item is not currently active.",
  },
  not_dispatched: {
    zh: "该步骤尚未派发执行。",
    en: "This step has not been dispatched yet.",
  },
  already_verified: {
    zh: "该记录已完成核验，无需重复操作。",
    en: "This item has already been verified.",
  },
  cannot_verify_report: {
    zh: "结构化检查报告校验未通过，请核对报告字段。",
    en: "Structured check report verification failed. Check the report payload.",
  },
  invalid_output_format: {
    zh: "交付产物格式不符合步骤契约，请检查附件与类型字段。",
    en: "Output format does not match the step contract. Check kind and artifact fields.",
  },
  idempotency_conflict: {
    zh: "检测到重复或冲突的请求标识，请刷新确认结果。",
    en: "Idempotency conflict detected. Refresh to verify the latest state.",
  },
  digest_mismatch: {
    zh: "内容摘要校验不一致，原件可能已更新，请刷新核对。",
    en: "Content digest mismatch. The underlying original may have changed—refresh and verify.",
  },
  required_resource_revoked: {
    zh: "所依赖的授权资源已被撤回，无法继续执行。",
    en: "A required authorized resource was revoked, so execution cannot continue.",
  },
  required_resource_unavailable: {
    zh: "所依赖的资源当前不可用，请刷新核对。",
    en: "A required resource is currently unavailable. Refresh and verify.",
  },
  resource_not_supplied: {
    zh: "缺少该步骤所需的授权上下文资源。",
    en: "Required authorized context resources were not supplied.",
  },
  resource_withdrawn: {
    zh: "相关上下文或记忆资产已被撤回。",
    en: "The referenced resource or memory asset has been withdrawn.",
  },
  target_session_unavailable: {
    zh: "目标会话当前不可用或已归档，请改派其他会话。",
    en: "The target session is unavailable or archived. Choose another session.",
  },

  // ── Artifacts, Files, Patches & Worktrees ──
  patch_manifest_mismatch: {
    zh: "补丁清单校验未通过，请核对变更文件与二进制载荷。",
    en: "The patch does not match its declared file manifest or binary payload.",
  },
  upload_unavailable: {
    zh: "当前会话暂不支持附件上传。",
    en: "File uploads are currently unavailable for this session.",
  },
  upload_conflict: {
    zh: "附件上传发生冲突，请刷新后重试。",
    en: "Upload conflict detected. Refresh and try uploading again.",
  },
  invalid_upload_key: {
    zh: "上传校验键无效，请重新选择文件上传。",
    en: "Invalid upload key. Select the file and try uploading again.",
  },
  invalid_upload_target: {
    zh: "附件上传目标房间无效。",
    en: "Invalid upload target conversation.",
  },
  artifact_changed: {
    zh: "附件版本已变更，请刷新后重新打开。",
    en: "This artifact changed. Refresh and reopen it.",
  },
  artifact_missing: {
    zh: "附件文件缺失或已被清理。",
    en: "The artifact file is missing or has been removed.",
  },
  artifact_registration_failed: {
    zh: "附件登记失败，请稍后重试。",
    en: "Failed to register the uploaded artifact. Please try again.",
  },
  artifact_too_large: {
    zh: "附件体积超出大小限制，请精简后再上传。",
    en: "The file exceeds the maximum upload size.",
  },
  attachment_unavailable: {
    zh: "该附件当前不可访问。",
    en: "This attachment is currently unavailable.",
  },
  publication_too_large: {
    zh: "产物大小超出允许上限，请精简后再试。",
    en: "The deliverable exceeds the allowed size limit. Trim it and try again.",
  },
  publication_unavailable: {
    zh: "目标原件当前不可用，可能已被清理或撤回。",
    en: "The requested original is unavailable or has been withdrawn.",
  },
  local_file_unavailable: {
    zh: "本地文件不可访问或已移动，请确认路径后重试。",
    en: "The local file is unavailable or has moved. Check the path and try again.",
  },
  file_access_unavailable: {
    zh: "当前无权访问该本地文件。",
    en: "Access to this file is currently unavailable.",
  },
  file_alias_denied: {
    zh: "检测到不允许的文件别名或符号链接，已拒绝读取。",
    en: "Disallowed file alias or symlink detected. Access was denied.",
  },
  invalid_file: {
    zh: "文件格式或内容无效，请检查后重试。",
    en: "The file is invalid. Check its format and try again.",
  },
  invalid_filename: {
    zh: "文件名包含不支持的字符，请修改后重试。",
    en: "Invalid filename. Rename the file and try again.",
  },
  invalid_path: {
    zh: "文件路径无效，请核对后重试。",
    en: "Invalid file path. Check the path and try again.",
  },
  outside_workspace: {
    zh: "目标路径超出当前工作区目录范围，已拒绝访问。",
    en: "The requested path is outside the allowed workspace directory.",
  },
  unsafe_sandbox_path: {
    zh: "检测到不安全的沙盒路径，操作已被拦截。",
    en: "Unsafe sandbox path detected. Operation blocked.",
  },
  not_utf8: {
    zh: "文件内容不是有效的 UTF-8 文本，无法以文本方式打开。",
    en: "The file is not valid UTF-8 text and cannot be opened in text mode.",
  },
  not_utf8_or_invalid_boundary: {
    zh: "文件内容存在无效 UTF-8 字节边界，无法解析。",
    en: "Invalid UTF-8 content or byte boundary encountered.",
  },
  destination_exists: {
    zh: "目标路径已存在同名文件，未执行覆盖。",
    en: "A file already exists at the destination path and was not overwritten.",
  },
  missing_workdir: {
    zh: "该会话尚未绑定有效的工作目录。",
    en: "This session does not have a valid working directory configured.",
  },
  workdir_busy: {
    zh: "目标工作目录正被占用，请稍后再试。",
    en: "The working directory is currently busy. Try again shortly.",
  },
  worktree_dirty: {
    zh: "工作树存在未提交改动，请先核对后再清理。",
    en: "The worktree has uncommitted changes. Review before removing it.",
  },
  dirty_worktree_protected: {
    zh: "工作树包含未提交改动，受保护机制拦截而未清理。",
    en: "This worktree has uncommitted changes and is protected from removal.",
  },
  worktree_busy: {
    zh: "工作树当前正在执行任务，请等待完成后重试。",
    en: "The worktree is currently busy. Try again once the active turn finishes.",
  },
  worktree_removing: {
    zh: "工作树正在回收中，请稍候。",
    en: "The worktree is already being removed.",
  },
  worktree_recovery_paused: {
    zh: "工作树恢复已暂停，请确认仓库目录已挂载且路径无误。",
    en: "Worktree recovery paused. Verify the repository mount and path.",
  },
  worktree_outside_root: {
    zh: "工作树路径超出允许的隔离根目录。",
    en: "The worktree path is outside the allowed isolation root.",
  },
  worktree_already_registered: {
    zh: "该工作树已登记在当前工作区中。",
    en: "This worktree is already registered.",
  },
  worktree_archived: {
    zh: "该工作树已归档，无法继续修改。",
    en: "This worktree is archived and can no longer be modified.",
  },
  worktree_cannot_be_repo_root: {
    zh: "隔离工作树不能直接指向主仓库根目录。",
    en: "A managed worktree cannot point directly to the main repository root.",
  },
  worktree_changed: {
    zh: "工作树状态已变更，请刷新后核对。",
    en: "Worktree state changed. Refresh and review before continuing.",
  },
  worktree_path_exists: {
    zh: "工作树目标目录已存在，请更换分支或路径。",
    en: "The target worktree path already exists. Choose another branch or path.",
  },
  worktree_path_missing: {
    zh: "工作树目录不存在，可能已被手动移除。",
    en: "The worktree directory is missing on disk.",
  },
  worktree_path_not_toplevel: {
    zh: "目标路径不是有效的 Git 工作树顶层目录。",
    en: "The target path is not a valid Git worktree top-level directory.",
  },
  worktree_repo_mismatch: {
    zh: "工作树所属仓库与当前绑定仓库不一致。",
    en: "The worktree belongs to a different repository than expected.",
  },
  repo_root_not_git_toplevel: {
    zh: "所选目录不是 Git 仓库根目录，请核对路径。",
    en: "The selected directory is not a Git repository root.",
  },
  invalid_base_commit: {
    zh: "指定的基线提交无效或不存在。",
    en: "The specified base commit is invalid or not found.",
  },
  invalid_branch_name: {
    zh: "分支名称格式无效，请检查后重试。",
    en: "Invalid Git branch name. Check the name and try again.",
  },
  invalid_isolation_root: {
    zh: "工作树隔离根目录配置无效。",
    en: "Invalid worktree isolation root directory.",
  },
  isolation_root_missing: {
    zh: "工作树隔离根目录不存在，请检查路径配置。",
    en: "The worktree isolation root directory does not exist.",
  },
  forbidden_git_force: {
    zh: "已拦截危险的强制 Git 操作。",
    en: "Force Git operations are blocked for safety.",
  },
  forbidden_git_operation: {
    zh: "该 Git 操作超出允许的安全范围，已被拦截。",
    en: "This Git operation is not permitted.",
  },
  symlink_escape: {
    zh: "检测到符号链接越界，已拒绝操作。",
    en: "Symlink escape detected. Operation was blocked for safety.",
  },

  // ── Learning, Memory, Models & General API ──
  model_not_authorized: {
    zh: "当前模型未获授权，请在学习设置中确认后再试。",
    en: "This model is not authorized in Learning settings.",
  },
  model_budget_exhausted: {
    zh: "当前模型调用预算已用尽，请检查学习设置中的限额。",
    en: "Model call budget exhausted. Check your limits in Learning settings.",
  },
  model_input_changed: {
    zh: "模型评估输入已变更，请重新预览后再执行。",
    en: "Model evaluation inputs changed. Refresh the preview before running.",
  },
  model_invocation_denied: {
    zh: "当前上下文不允许调用该模型。",
    en: "Model invocation is not permitted in the current context.",
  },
  model_preview_changed: {
    zh: "模型调用预览已变更，请重新确认。",
    en: "Model invocation preview changed. Confirm again before continuing.",
  },
  stale_model_lease: {
    zh: "模型执行租约已过期，请重新发起。",
    en: "The model execution lease expired. Retry the operation.",
  },
  recommended_models_unavailable: {
    zh: "推荐模型配置当前不可用，请检查本地宿主连接。",
    en: "Recommended models are currently unavailable. Check your local host connections.",
  },
  capability_disabled: {
    zh: "该学习能力尚未开启，请先在学习设置中启用。",
    en: "This learning capability is disabled. Enable it in Learning settings first.",
  },
  capability_unavailable: {
    zh: "目标功能模块当前不可用。",
    en: "This capability is currently unavailable.",
  },
  module_unavailable: {
    zh: "对应功能模块未启用或当前不可用。",
    en: "The requested module is not enabled or currently unavailable.",
  },
  memory_model_disabled: {
    zh: "记忆提炼模型当前未启用，请在学习设置中开启。",
    en: "The memory curation model is disabled. Enable it in Learning settings.",
  },
  memory_revival_blocked: {
    zh: "该记忆条目与已撤回守则冲突，已被防复燃护栏拦截。",
    en: "This memory conflicts with a withdrawn rule and was blocked from revival.",
  },
  memory_size: {
    zh: "记忆内容超出长度限制，请精简后再保存。",
    en: "Memory content exceeds the size limit. Shorten it and try again.",
  },
  memory_unavailable: {
    zh: "目标记忆记录当前不可访问。",
    en: "This memory record is currently unavailable.",
  },
  incompatible_memory_scope: {
    zh: "记忆作用域与来源权限边界不兼容。",
    en: "The memory scope is incompatible with the source permission boundary.",
  },
  usercard_private_only: {
    zh: "个人偏好卡片仅限私有作用域，不可跨房共享。",
    en: "User preference cards are private only and cannot be shared across rooms.",
  },
  learning_source_unavailable: {
    zh: "所引用的学习来源当前不可访问。",
    en: "The referenced learning source is currently unavailable.",
  },
  source_revoked: {
    zh: "所引用的来源授权已被撤回，无法继续使用。",
    en: "Authorization for the referenced source has been revoked.",
  },
  source_changed: {
    zh: "来源内容已变化，请刷新后再试。",
    en: "The source content changed. Refresh and try again.",
  },
  source_unavailable: {
    zh: "所引用的来源当前不可访问。",
    en: "The referenced source is currently unavailable.",
  },
  private_source_not_shareable: {
    zh: "私有来源不可共享到公共范围。",
    en: "Private sources cannot be shared publicly.",
  },
  invalid_share_boundary: {
    zh: "共享边界校验未通过，请核对目标作用域。",
    en: "Share boundary check failed. Review the target scope.",
  },
  incomplete_share: {
    zh: "共享授权不完整，请核对来源后重试。",
    en: "Context share is incomplete. Check the selected sources and try again.",
  },
  conflicting_asset: {
    zh: "学习资产存在版本冲突，请刷新后重试。",
    en: "Asset version conflict detected. Refresh and try again.",
  },
  duplicate_asset: {
    zh: "已存在相同的学习资产，无需重复创建。",
    en: "An identical learning asset already exists.",
  },
  duplicate_source: {
    zh: "请勿重复选择相同的来源记录。",
    en: "Duplicate source selected. Remove duplicates and try again.",
  },
  duplicate_version: {
    zh: "该资产版本已存在。",
    en: "This asset version already exists.",
  },
  unknown_version: {
    zh: "未找到指定的资产版本，请刷新核对。",
    en: "The specified version could not be found. Refresh and try again.",
  },
  invalid_asset_kind: {
    zh: "不支持的学习资产类型。",
    en: "Unsupported learning asset kind.",
  },
  invalid_asset_status: {
    zh: "当前资产状态不允许执行此操作。",
    en: "This action is not valid for the current asset status.",
  },
  invalid_decision: {
    zh: "无效的决策操作，请刷新后重试。",
    en: "Invalid decision action. Refresh and try again.",
  },
  invalid_scope: {
    zh: "作用域参数无效，请检查后重试。",
    en: "Invalid scope specified. Check your selection and try again.",
  },
  invalid_catalog_revision: {
    zh: "资产目录版本已变更，请刷新后重试。",
    en: "The catalog revision changed. Refresh and try again.",
  },
  invalid_action_key: {
    zh: "操作标识无效，请刷新页面后重试。",
    en: "Invalid action key. Refresh and try again.",
  },
  invalid_cursor: {
    zh: "分页游标无效，请重新查询。",
    en: "Invalid pagination cursor. Run the query again.",
  },
  invalid_limit: {
    zh: "查询条数超出允许范围。",
    en: "Requested limit is out of the allowed range.",
  },
  invalid_notify: {
    zh: "通知配置参数无效。",
    en: "Invalid notification setting.",
  },
  budget_exhausted: {
    zh: "当前操作预算已用尽，请稍后再试或调整限额。",
    en: "Budget exhausted. Adjust your limit or try again later.",
  },
  probe_budget_exhausted: {
    zh: "探针回放预算已用尽。",
    en: "Probe replay budget exhausted.",
  },
  probe_not_authorized: {
    zh: "当前探针执行未获授权。",
    en: "Probe execution is not authorized.",
  },
  maintenance_not_authorized: {
    zh: "后台维护任务未获授权。",
    en: "Background maintenance is not authorized.",
  },
  history_not_supported: {
    zh: "该会话类型不支持读取历史记录。",
    en: "History inspection is not supported for this session type.",
  },
  usage_unavailable: {
    zh: "用量统计数据当前不可用。",
    en: "Usage telemetry is currently unavailable.",
  },
  request_aborted: {
    zh: "请求已取消。",
    en: "The request was cancelled.",
  },
  request_too_large: {
    zh: "请求内容过大，请精简后再试。",
    en: "The request payload is too large. Reduce its size and try again.",
  },
  not_found: {
    zh: "未找到对应记录，请刷新后重试。",
    en: "The requested item could not be found.",
  },
  unavailable: {
    zh: "目标资源当前不可访问。",
    en: "This resource is currently unavailable.",
  },
  offline_write_blocked: {
    zh: "离线重连中，暂未提交，草稿已保留。",
    en: "Offline while reconnecting. Nothing was submitted and your draft is preserved.",
  },
};

const CJK_RE = /[\u4e00-\u9fff]/;
const SNAKE_TOKEN_RE = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/i;
const HTTP_PREFIX_RE = /^HTTP\s+\d+(?:\s*:\s*|\s+|$)/i;
const BARE_STATUS_RE = /^\d{3}$/;
const NETWORK_ERR_RE =
  /\b(failed to fetch|networkerror|load failed|network request failed|fetch failed|err_internet_disconnected|err_connection_refused|err_network_changed|aborterror|the operation was aborted|timeout)\b/i;

const FALLBACK_EMPTY: BilingualErrorMessage = {
  zh: "操作未能完成，请稍后重试。",
  en: "Action failed. Please try again.",
};

const FALLBACK_GENERIC: BilingualErrorMessage = {
  zh: "操作未能完成，请刷新后重试。",
  en: "Action failed. Refresh and try again.",
};

const FALLBACK_NETWORK: BilingualErrorMessage = {
  zh: "本地服务连接暂时中断，请稍后重试。",
  en: "Connection to the local service was interrupted. Please try again.",
};

function lookupCodeMessage(key: string): BilingualErrorMessage | undefined {
  if (!key) return undefined;
  if (Object.hasOwn(CODE_MESSAGES, key)) return CODE_MESSAGES[key];
  const lower = key.toLowerCase();
  return Object.hasOwn(CODE_MESSAGES, lower) ? CODE_MESSAGES[lower] : undefined;
}

/**
 * Single centralized error localization exit (`ux-check` + `W6-DEFECT-01`).
 * Strips colon-, space-, and bare HTTP status prefixes before empty/status checks, maps all
 * known backend error codes symmetrically via `CODE_MESSAGES` using `Object.hasOwn` guards,
 * normalizes network/abort errors in both locales, and blocks unmapped raw or embedded
 * `snake_case` tokens in both `zh-CN` and `en`.
 */
export function localizeErrorMessage(error: unknown, lang: Language = language()): string {
  const raw = (error instanceof Error ? error.message : typeof error === "string" ? error : String(error ?? "")).trim();
  const zh = lang === "zh-CN";
  const pick = (entry: BilingualErrorMessage) => (zh ? entry.zh : entry.en);

  if (!raw) return pick(FALLBACK_EMPTY);

  // Strip leading `HTTP 403:`, `HTTP 404 `, or bare `HTTP 500` BEFORE checking for empty / bare status.
  const normalized = raw.replace(HTTP_PREFIX_RE, "").trim();
  if (!normalized || BARE_STATUS_RE.test(normalized)) return pick(FALLBACK_GENERIC);

  const exactEntry = lookupCodeMessage(normalized);
  if (exactEntry) return pick(exactEntry);

  const prefixCode = normalized.split(/[:\s]/, 1)[0]?.trim() ?? "";
  // Restrict prefix lookup for single-word codes (`cancelled`, `unavailable`) to `code:` form so
  // natural English sentences like "Cancelled by user during export" remain untouched.
  const allowPrefixLookup =
    prefixCode.length > 0 && (SNAKE_TOKEN_RE.test(prefixCode) || normalized.startsWith(`${prefixCode}:`));
  const prefixEntry = allowPrefixLookup ? lookupCodeMessage(prefixCode) : undefined;
  if (prefixEntry) return pick(prefixEntry);

  if (NETWORK_ERR_RE.test(normalized)) return pick(FALLBACK_NETWORK);

  if (zh) {
    const zhLabels = chinese as Record<string, string>;
    const translated = Object.hasOwn(zhLabels, normalized) ? zhLabels[normalized] : undefined;
    if (translated && CJK_RE.test(translated) && !SNAKE_TOKEN_RE.test(translated)) return translated;
    // Preserve clean Chinese sentences that contain zero raw internal snake_case identifiers.
    if (CJK_RE.test(normalized) && !SNAKE_TOKEN_RE.test(normalized)) return normalized;
    return FALLBACK_GENERIC.zh;
  }

  // English surface: never leak unmapped raw or embedded snake_case backend identifiers.
  if (SNAKE_TOKEN_RE.test(normalized)) return FALLBACK_GENERIC.en;
  return normalized;
}
