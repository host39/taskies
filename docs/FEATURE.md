# Taskies Features

This specification describes the product at Taskies revision `813aff9` and approved work still pending. Read it with IDEA.md and ARCHITECTURE.md. Feature IDs identify observable outcomes. A compatible implementation may choose different internal modules and transport paths unless a section specifies compatibility with a peer, format, device entry point or command. References to another feature ID refer to this document.

## Scope and Shared Rules

**Supported** means the behavior exists on the platforms named in the entry, with the listed prerequisites. This includes opt-in integrations and operator features. **Required** means the outcome has been approved and remains pending or has a known gap. A closed issue alone is insufficient to count a feature as supported. Open Questions lists choices that are still unsettled. Read the platforms and limits within each entry before claiming support.

| Role or surface | Baseline |
| --- | --- |
| Local user | The web app and installed Linux and Android apps can create, organize, search and complete local work without a server. |
| Browser or installed PWA | Browser persistence and supported install/offline launch. Network sync requires the application to be running in a tab or installed web window. |
| Installed Linux app | Local desktop storage, tray and background operation while the app is running, capture shortcut and desktop notifications subject to OS permissions and desktop capabilities. |
| Android app | Local native persistence, scheduled background runs, widgets, quick capture, OS notifications and optional Android task-provider integration. OS power, permissions and network restrictions apply. |
| Account holder | Connect chosen sync backends independently and decide which compatible account or list receives each record. Approve optional links and integrations. |
| Shared list owner, editor and viewer | List roles govern visibility and mutations. Membership in one list does not imply membership in a sub-list. |
| Self-hosting operator and administrator | Operator manages the deployment and secrets. An authenticated administrator manages server accounts under the configured authentication and registration policy. |
| Tool caller | Use AI Helper, MCP or a supported Copilot host with the permissions and consent of that surface. |
| Windows and macOS | Shared native implementation and partial checks exist. Installed release acceptance remains deferred. The web product remains available. |
| Out of scope | iOS and iPadOS apps, DecSync CC, Notion integration and app-store publication. |

A **workspace** is the device's local working data across its configured sources. An **account** identifies one configured sync backend and credentials. The **home account** owns global labels, filters, views and settings if selected. The **Inbox** is a local special list. A **project** is a user list, which may contain sections and tasks and can have a parent project. A **subtask** is a task with a parent task, separate from project nesting. A **shared list** is a specific project with accepted members and explicit roles. An **occurrence** is one instance of repeating work. The **outbox** stores durable pending changes separate from the last known remote state. A **tombstone** leaves durable evidence of deletion for other devices.

For operations needing a local calendar day, use the person's local date. Date-only values represent a day without a clock time. Timed dates keep their precision. Tool requests with no platform time zone use an explicit offset. A task exists after its local write succeeds, even before remote confirmation. Local failure must not be shown as success. Keep unsent work and report recovery when remote operations fail. Treat each selected source, peer, vault identity and list role as a separate authority. Scope cross-account copies and remote effects explicitly and preserve ordinary local operation when a server is unavailable.

## Feature Index

| ID | Feature | Status | Area |
| --- | --- | --- | --- |
| F-001 | [Create and Edit Tasks](#f-001-create-and-edit-tasks) | Supported | Tasks, Organizers, and Views |
| F-002 | [In-App Quick Add](#f-002-in-app-quick-add) | Supported | Tasks, Organizers, and Views |
| F-003 | [Single-Field In-App Quick Add](#f-003-single-field-in-app-quick-add) | Required | Tasks, Organizers, and Views |
| F-004 | [Context and Default Precedence](#f-004-context-and-default-precedence) | Supported | Tasks, Organizers, and Views |
| F-005 | [Capture Syntax](#f-005-capture-syntax) | Supported | Tasks, Organizers, and Views |
| F-006 | [Task Status and Recovery](#f-006-task-status-and-recovery) | Supported | Tasks, Organizers, and Views |
| F-007 | [Subtasks and Tree Operations](#f-007-subtasks-and-tree-operations) | Supported | Tasks, Organizers, and Views |
| F-008 | [Delete Safely and Undo](#f-008-delete-safely-and-undo) | Supported | Tasks, Organizers, and Views |
| F-009 | [Prevent Edits From Recreating a Deleted Tree](#f-009-prevent-edits-from-recreating-a-deleted-tree) | Required | Tasks, Organizers, and Views |
| F-010 | [Attach Files](#f-010-attach-files) | Supported | Tasks, Organizers, and Views |
| F-011 | [Organize Projects](#f-011-organize-projects) | Supported | Tasks, Organizers, and Views |
| F-012 | [Organize Sections and Move Tasks](#f-012-organize-sections-and-move-tasks) | Supported | Tasks, Organizers, and Views |
| F-013 | [Copy Projects and Review Conflicts](#f-013-copy-projects-and-review-conflicts) | Supported | Tasks, Organizers, and Views |
| F-014 | [Labels and Priorities](#f-014-labels-and-priorities) | Supported | Tasks, Organizers, and Views |
| F-015 | [Inbox, All Tasks, and Completed](#f-015-inbox-all-tasks-and-completed) | Supported | Tasks, Organizers, and Views |
| F-016 | [Today and Upcoming](#f-016-today-and-upcoming) | Supported | Tasks, Organizers, and Views |
| F-017 | [Delayed Start and Visibility](#f-017-delayed-start-and-visibility) | Supported | Tasks, Organizers, and Views |
| F-018 | [Scope, Group, and Sort](#f-018-scope-group-and-sort) | Supported | Tasks, Organizers, and Views |
| F-019 | [Boards and Drag-and-Drop](#f-019-boards-and-drag-and-drop) | Supported | Tasks, Organizers, and Views |
| F-020 | [Calendar Navigation](#f-020-calendar-navigation) | Supported | Tasks, Organizers, and Views |
| F-021 | [Project Repeating Tasks on the Calendar](#f-021-project-repeating-tasks-on-the-calendar) | Supported | Tasks, Organizers, and Views |
| F-022 | [Search Tasks and Navigate Results](#f-022-search-tasks-and-navigate-results) | Supported | Tasks, Organizers, and Views |
| F-023 | [Saved Filters and Builder](#f-023-saved-filters-and-builder) | Supported | Tasks, Organizers, and Views |
| F-024 | [Filter Logic and Limits](#f-024-filter-logic-and-limits) | Supported | Tasks, Organizers, and Views |
| F-025 | [Scheduling Dates and Times](#f-025-scheduling-dates-and-times) | Supported | Tasks, Organizers, and Views |
| F-026 | [Configure Recurrence](#f-026-configure-recurrence) | Supported | Tasks, Organizers, and Views |
| F-027 | [Advance and End Recurrence](#f-027-advance-and-end-recurrence) | Supported | Tasks, Organizers, and Views |
| F-028 | [Estimate Work and Run Timers](#f-028-estimate-work-and-run-timers) | Supported | Time, Alerts, and Capture |
| F-029 | [Maintain Time Entries](#f-029-maintain-time-entries) | Supported | Time, Alerts, and Capture |
| F-030 | [Read and Export Time Reports](#f-030-read-and-export-time-reports) | Supported | Time, Alerts, and Capture |
| F-031 | [Plan Reminders](#f-031-plan-reminders) | Supported | Time, Alerts, and Capture |
| F-032 | [Handle Reminder Notifications](#f-032-handle-reminder-notifications) | Supported | Time, Alerts, and Capture |
| F-033 | [Reminder Platforms and Permissions](#f-033-reminder-platforms-and-permissions) | Supported | Time, Alerts, and Capture |
| F-034 | [Quiet Hours and Daily Summary](#f-034-quiet-hours-and-daily-summary) | Supported | Time, Alerts, and Capture |
| F-035 | [Linux Desktop Quick Capture](#f-035-linux-desktop-quick-capture) | Supported | Time, Alerts, and Capture |
| F-036 | [Android Quick Capture](#f-036-android-quick-capture) | Supported | Time, Alerts, and Capture |
| F-037 | [Android Task List Widgets](#f-037-android-task-list-widgets) | Supported | Time, Alerts, and Capture |
| F-038 | [Android Widget Actions](#f-038-android-widget-actions) | Supported | Time, Alerts, and Capture |
| F-039 | [Desktop and Mobile Navigation](#f-039-desktop-and-mobile-navigation) | Supported | Navigation and Presentation |
| F-040 | [Keyboard and Accessible Controls](#f-040-keyboard-and-accessible-controls) | Supported | Navigation and Presentation |
| F-041 | [Display Preferences](#f-041-display-preferences) | Supported | Navigation and Presentation |
| F-042 | [Loading, Error, and Empty States](#f-042-loading-error-and-empty-states) | Supported | Navigation and Presentation |
| F-043 | [Protect Task State Across Tabs](#f-043-protect-task-state-across-tabs) | Supported | Navigation and Presentation |
| F-044 | [Contextual Desktop Task Composer](#f-044-contextual-desktop-task-composer) | Required | Navigation and Presentation |
| F-100 | [Local Workspace Without an Account](#f-100--local-workspace-without-an-account) | Supported | Accounts and Access |
| F-101 | [Independent Connections and Local Ownership](#f-101--independent-connections-and-local-ownership) | Supported | Accounts and Access |
| F-102 | [Selecting Where Workspace Data Lives](#f-102--selecting-where-workspace-data-lives) | Supported | Accounts and Access |
| F-103 | [Removing and Reconnecting a Source](#f-103--removing-and-reconnecting-a-source) | Supported | Accounts and Access |
| F-104 | [Server Setup and Registration](#f-104--server-setup-and-registration) | Supported | Accounts and Access |
| F-105 | [Password Sign-In and Change](#f-105--password-sign-in-and-change) | Supported | Accounts and Access |
| F-106 | [Email Sign-In, Recovery, and Abuse Protection](#f-106--email-sign-in-recovery-and-abuse-protection) | Supported | Accounts and Access |
| F-107 | [OpenID Connect Across Web and Installed Apps](#f-107--openid-connect-across-web-and-installed-apps) | Supported | Accounts and Access |
| F-108 | [Second Factors and Sign-In Passkeys](#f-108--second-factors-and-sign-in-passkeys) | Supported | Accounts and Access |
| F-109 | [Sessions and Account Boundaries](#f-109--sessions-and-account-boundaries) | Supported | Accounts and Access |
| F-110 | [Account Administration and Credential Policy](#f-110--account-administration-and-credential-policy) | Supported | Accounts and Access |
| F-111 | [Preserve Unreadable Encrypted Records](#f-111--preserve-unreadable-encrypted-records) | Required | Accounts and Access |
| F-112 | [Encrypted Data and Default Server Access](#f-112--encrypted-data-and-default-server-access) | Supported | Account Encryption and Recovery |
| F-164 | [Rename the Encryption Switch](#f-164--rename-the-encryption-switch) | Required | Account Encryption and Recovery |
| F-113 | [Vault Identity and Verification](#f-113--vault-identity-and-verification) | Supported | Account Encryption and Recovery |
| F-114 | [Device Key Storage](#f-114--device-key-storage) | Supported | Account Encryption and Recovery |
| F-115 | [Recovery Key, Passphrase, and Password Slot](#f-115--recovery-key-passphrase-and-password-slot) | Supported | Account Encryption and Recovery |
| F-116 | [Approving Another Device](#f-116--approving-another-device) | Supported | Account Encryption and Recovery |
| F-117 | [Security Keys and Encryption Passkeys](#f-117--security-keys-and-encryption-passkeys) | Supported | Account Encryption and Recovery |
| F-118 | [Changing Access Mode and Rotating an Exposed Key](#f-118--changing-access-mode-and-rotating-an-exposed-key) | Supported | Account Encryption and Recovery |
| F-119 | [Start Over and Unrecoverable Data](#f-119--start-over-and-unrecoverable-data) | Supported | Account Encryption and Recovery |
| F-120 | [Server-Visible Metadata and Authorized Work](#f-120--server-visible-metadata-and-authorized-work) | Supported | Account Encryption and Recovery |
| F-121 | [Encryption Compatibility and Failing Closed](#f-121--encryption-compatibility-and-failing-closed) | Required | Account Encryption and Recovery |
| F-122 | [Durable Offline Edits](#f-122--durable-offline-edits) | Supported | Synchronization |
| F-123 | [Sync Triggers, Retries, and Backoff](#f-123--sync-triggers-retries-and-backoff) | Supported | Synchronization |
| F-124 | [Android Background and Installed Client Ownership](#f-124--android-background-and-installed-client-ownership) | Supported | Synchronization |
| F-125 | [Taskies API Transport and Limits](#f-125--taskies-api-transport-and-limits) | Supported | Synchronization |
| F-126 | [Conflicts and Validated Deletions](#f-126--conflicts-and-validated-deletions) | Supported | Synchronization |
| F-127 | [When an Edit Wins Against a Deletion](#f-127--when-an-edit-wins-against-a-deletion) | Supported | Synchronization |
| F-128 | [Recovery After a PostgreSQL Restore](#f-128--recovery-after-a-postgresql-restore) | Supported | Synchronization |
| F-129 | [Supported Source Formats and Setup](#f-129--supported-source-formats-and-setup) | Supported | Synchronization |
| F-130 | [CalDAV Discovery and Project Mapping](#f-130--caldav-discovery-and-project-mapping) | Supported | Synchronization |
| F-131 | [CalDAV Task Mapping and Round Trips](#f-131--caldav-task-mapping-and-round-trips) | Supported | Synchronization |
| F-132 | [CalDAV Concurrency and Missing Resources](#f-132--caldav-concurrency-and-missing-resources) | Supported | Synchronization |
| F-133 | [CalDAV Reminders and Provider Bounds](#f-133--caldav-reminders-and-provider-bounds) | Supported | Synchronization |
| F-134 | [EteSync Account and Collections](#f-134--etesync-account-and-collections) | Supported | Synchronization |
| F-135 | [WebDAV Requirements and Record Format](#f-135--webdav-requirements-and-record-format) | Supported | Synchronization |
| F-136 | [WebDAV Recovery and Concurrent Editing](#f-136--webdav-recovery-and-concurrent-editing) | Supported | Synchronization |
| F-137 | [Android DAVx⁵](#f-137--android-davx⁵) | Supported | Synchronization |
| F-138 | [Cross-Source Transfer and Verified Move](#f-138--cross-source-transfer-and-verified-move) | Supported | Synchronization |
| F-139 | [Background Availability Promise](#f-139--background-availability-promise) | Required | Synchronization |
| F-140 | [Shared List Scope and Roles](#f-140--shared-list-scope-and-roles) | Supported | Shared Lists |
| F-141 | [Invitations and Participant Management](#f-141--invitations-and-participant-management) | Supported | Shared Lists |
| F-142 | [List Keys, Verification, and Trust Changes](#f-142--list-keys-verification-and-trust-changes) | Supported | Shared Lists |
| F-143 | [Removal, Leaving, and List Key Replacement](#f-143--removal-leaving-and-list-key-replacement) | Supported | Shared Lists |
| F-144 | [Shared Record Origin and Visibility](#f-144--shared-record-origin-and-visibility) | Supported | Shared Lists |
| F-145 | [Shared and Private Data](#f-145--shared-and-private-data) | Supported | Shared Lists |
| F-146 | [Separate List Imports and Matching a Restored List](#f-146--separate-list-imports-and-matching-a-restored-list) | Supported | Shared Lists |
| F-147 | [Explicit Merge, Independent Copy, or Keep Both](#f-147--explicit-merge-independent-copy-or-keep-both) | Supported | Shared Lists |
| F-148 | [Local File Attachment Limits and Names](#f-148--local-file-attachment-limits-and-names) | Supported | Attachment Storage and Transfers |
| F-149 | [Attachment Preview, Save, and Handoff](#f-149--attachment-preview-save-and-handoff) | Supported | Attachment Storage and Transfers |
| F-150 | [Taskies File Transport and Storage](#f-150--taskies-file-transport-and-storage) | Supported | Attachment Storage and Transfers |
| F-151 | [Attachments Across Providers and Backups](#f-151--attachments-across-providers-and-backups) | Supported | Attachment Storage and Transfers |
| F-152 | [Transfer and Archive Processing Bounds](#f-152--transfer-and-archive-processing-bounds) | Supported | Attachment Storage and Transfers |
| F-153 | [Portable Backup Contents and Selected Projects](#f-153--portable-backup-contents-and-selected-projects) | Supported | Backup and Restore |
| F-154 | [Portable Archive Format and Validation](#f-154--portable-archive-format-and-validation) | Supported | Backup and Restore |
| F-155 | [Password-Protected Backups](#f-155--password-protected-backups) | Supported | Backup and Restore |
| F-156 | [Import Preview, Merge, Replace, and Undo](#f-156--import-preview-merge-replace-and-undo) | Supported | Backup and Restore |
| F-157 | [Repairs During Import](#f-157--repairs-during-import) | Supported | Backup and Restore |
| F-158 | [Scheduled App Backups and Retention](#f-158--scheduled-app-backups-and-retention) | Supported | Backup and Restore |
| F-159 | [Backup Storage on Each Client](#f-159--backup-storage-on-each-client) | Supported | Backup and Restore |
| F-160 | [Server Backup Setup, Scope, and Retention](#f-160--server-backup-setup-scope-and-retention) | Supported | Backup and Restore |
| F-161 | [Server Backup Concurrency and Cooldowns](#f-161--server-backup-concurrency-and-cooldowns) | Supported | Backup and Restore |
| F-162 | [Server Backup Restore and Undo](#f-162--server-backup-restore-and-undo) | Supported | Backup and Restore |
| F-163 | [Operator Recovery After a Full Database Restore](#f-163--operator-recovery-after-a-full-database-restore) | Supported | Backup and Restore |
| F-200 | [Connect an independent peer](#f-200-connect-an-independent-peer) | Supported | Connected Apps |
| F-201 | [Project scheduled habits as tasks](#f-201-project-scheduled-habits-as-tasks) | Supported | Connected Apps |
| F-202 | [Link, create and recover a Milestones task](#f-202-link-create-and-recover-a-milestones-task) | Supported | Connected Apps |
| F-203 | [Pair projects and admit selected work](#f-203-pair-projects-and-admit-selected-work) | Supported | Connected Apps |
| F-204 | [Reconcile selected planning fields](#f-204-reconcile-selected-planning-fields) | Supported | Connected Apps |
| F-205 | [Exchange one-time completion and reviewed deletions](#f-205-exchange-one-time-completion-and-reviewed-deletions) | Supported | Connected Apps |
| F-206 | [Share tracked time and recurring completion summaries](#f-206-share-tracked-time-and-recurring-completion-summaries) | Supported | Connected Apps |
| F-207 | [Complete whole-project and recurring two-way Milestones coverage](#f-207-complete-whole-project-and-recurring-two-way-milestones-coverage) | Required | Connected Apps |
| F-208 | [Support Habits links for encrypted peer accounts](#f-208-support-habits-links-for-encrypted-peer-accounts) | Required | Connected Apps |
| F-209 | [Pair existing labels and apply one reviewed label](#f-209-pair-existing-labels-and-apply-one-reviewed-label) | Supported | Connected Apps |
| F-210 | [Configure and open the in-app AI Helper](#f-210-configure-and-open-the-in-app-ai-helper) | Supported | Assistant and Tool Clients |
| F-211 | [Scope, preview and reverse AI actions](#f-211-scope-preview-and-reverse-ai-actions) | Supported | Assistant and Tool Clients |
| F-212 | [Offer the common task tools](#f-212-offer-the-common-task-tools) | Supported | Assistant and Tool Clients |
| F-213 | [Run a local MCP connector](#f-213-run-a-local-mcp-connector) | Supported | Assistant and Tool Clients |
| F-214 | [Operate a hosted MCP connector](#f-214-operate-a-hosted-mcp-connector) | Supported | Assistant and Tool Clients |
| F-215 | [Install and sign in to the Copilot plugin](#f-215-install-and-sign-in-to-the-copilot-plugin) | Supported | Assistant and Tool Clients |
| F-216 | [Approve private browser sign-in in Copilot](#f-216-approve-private-browser-sign-in-in-copilot) | Required | Assistant and Tool Clients |
| F-220 | [Deploy a self-hosted API and web app](#f-220-deploy-a-self-hosted-api-and-web-app) | Supported | Deployment, Maintenance and Platform Delivery |
| F-221 | [Operate the server and diagnose bounded failures](#f-221-operate-the-server-and-diagnose-bounded-failures) | Supported | Deployment, Maintenance and Platform Delivery |
| F-222 | [Serve an installable offline web app](#f-222-serve-an-installable-offline-web-app) | Supported | Deployment, Maintenance and Platform Delivery |
| F-223 | [Limit outbound disclosure and identify trust boundaries](#f-223-limit-outbound-disclosure-and-identify-trust-boundaries) | Supported | Deployment, Maintenance and Platform Delivery |
| F-224 | [Distribute verifiable builds](#f-224-distribute-verifiable-builds) | Supported | Deployment, Maintenance and Platform Delivery |
| F-225 | [Publish and verify the first signed Android release](#f-225-publish-and-verify-the-first-signed-android-release) | Required | Deployment, Maintenance and Platform Delivery |
| F-226 | [Deliver the deferred installed Windows app](#f-226-deliver-the-deferred-installed-windows-app) | Required | Deployment, Maintenance and Platform Delivery |
| F-227 | [Deliver the deferred installed macOS app](#f-227-deliver-the-deferred-installed-macos-app) | Required | Deployment, Maintenance and Platform Delivery |
| F-228 | [Use the Android keyring on fresh installs](#f-228-use-the-android-keyring-on-fresh-installs) | Required | Deployment, Maintenance and Platform Delivery |

## Tasks, Organizers, and Views

### F-001 Create and Edit Tasks

Status: **Supported**.

Create a task in the Inbox or from its destination view. Add Task opens a composer with a title, description, project and section, priority, labels, start, due date, recurrence, and reminders. Add Task commits the draft. Opening or dismissing an unsubmitted draft creates no task. A title is required. Open an existing task to edit its title and description, change scheduling and organization, complete it, add subtasks and attachments, or record time. Existing tasks open alongside the page at desktop widths and in a sheet on narrow screens. Multiline descriptions remain available when reopening a saved task.

### F-002 In-App Quick Add

Status: **Supported**.

Open Quick Add from the app and begin typing in the focused title field. Press Enter to submit a valid task, or Escape to dismiss the dialog. The compact composer applies task defaults and currently offers Description and field controls. Recognized inline tokens can fill fields, and clicking a highlighted token keeps that text in the task title. If a typed project matches more than one eligible project, choose the right project before filing the task.

### F-003 Single-Field In-App Quick Add

Status: **Required**.

The in-app Quick Add surface is a thin bar with a single focused input. Enter creates a task using its typed title and the applicable defaults. Escape closes the bar without creating a task. A full set of fields is available through Add Task in the list or view.

### F-004 Context and Default Precedence

Status: **Supported**.

Resolve each field separately. Explicit input wins, followed by recognized title tokens, the opening view's context, the target project's defaults and its ancestors' defaults, global defaults, and the built-in fallback. An explicitly picked set of labels replaces inherited labels. Otherwise, applicable labels accumulate without duplicates. Explicitly clearing an inherited date or time keeps it clear. If a saved default refers to a project, section, or label that no longer exists, skip that choice. Changes to defaults affect newly created tasks.

- Add from a project section and the new task starts in that section. Add a subtask and it starts under its parent in the same project and section.
- Add from a dated context and the date is suggested. A date typed into the title or chosen in the editor takes precedence.
- With no eligible project choice, use the Inbox and default priority P4. Use the selected defaults for priority, labels, reminders, recurrence, and other supported fields.

### F-005 Capture Syntax

Status: **Supported**.

English, case-insensitive title parsing can recognize #project, /section, @label, P1–P4, dates and times, a start, and an `every` or `every!` recurrence. A named project or label can span words when it matches a known name. An unknown project token remains in the title. A new single-token label can be created as part of saving. A relative phrase is interpreted relative to the time the capture was made. For example, `Call Pat tomorrow 5pm #Work @calls p1` can file the title Call Pat with a due time, project, label and priority. The author can choose to keep highlighted words literally in the title. An isolated word such as May in Call May should stay in the title. Punctuation in ordinary title text keeps its original spacing. Android and desktop capture use the original text as the title when parsing consumes the entire input.

### F-006 Task Status and Recovery

Status: **Supported**.

Complete an open task once and it leaves active views according to their completion settings. Reopen a completed task to restore it to active work. Completed tasks are available in Completed. A tick also saves if navigation removes the row during its animation. Completion and its Undo preserve the task's description, organization, priorities, and changes synced since completion. Undo refuses when it would replace a newer edit to the same field. A recurring task has separate actions to advance its schedule and to Complete Forever.

### F-007 Subtasks and Tree Operations

Status: **Supported**.

Add subtasks to subtasks to make a task tree. A new child inherits the parent's project and section. Moving a parent moves the subtree. Completing all required one-off children can complete their parent, and reopening a child can reopen its parent. An open repeating child does not block completion. Complete All applies to the subtree as one undoable action. Open a task to see its children. List rows distinguish a parent with subtasks, an ordinary task, and a recurring task.

### F-008 Delete Safely and Undo

Status: **Supported**.

Deleting a parent task, section or project uses its current dependent scope. Project deletion includes descendant projects, sections, and their tasks, and a task deletion includes its children, attachments and time entries. Inbox cannot be deleted. If a child, attachment or time entry was added elsewhere after the deletion was offered, ask for confirmation of the new scope before removing it. Undo restores the deleted records and their relationships through the workspace operation.

### F-009 Prevent Edits From Recreating a Deleted Tree

Status: **Required**.

If one tab deletes a task or project, stale task or subtask edits in another tab must not recreate the deleted records or save an orphan. Subtask creation checks the parent in the same transaction that saves the child. If the parent changed or disappeared, Taskies reports that the record changed and keeps the subtask draft in the open form. If the subtask was saved first, the deletion review includes it before anything is removed.

### F-010 Attach Files

Status: **Supported**.

Attach a nonempty file up to 25 MiB to a task. The task shows the stored name and size and offers to open or download the file. Metadata and bytes save together. A failed write does not leave a successful-looking attachment entry. Deleting and undoing the attachment restores the exact bytes. Inline preview is limited to recognized safe formats. Other types use the file handoff. Android uses the device's file picker and hands verified content to the platform when opening externally. Attachment transport and access in other accounts follow the source's capabilities.

### F-011 Organize Projects

Status: **Supported**.

Organize work in a project, or keep unfiled work in the Inbox. Project organization includes names, colors, navigation order, and nested projects. A project cannot become its own ancestor. Project rows can be expanded to reveal descendants. Favorites apply to saved filters. Editing the hierarchy preserves tasks and sections. Source placement governs which list a task belongs to and which actions are available. Local project organization is available without a sync account.

### F-012 Organize Sections and Move Tasks

Status: **Supported**.

Create, rename, reorder, and delete sections in a project. A task can be moved to a project without a section, or into a specific section of that project. Moving a task or its subtree between accounts carries its time entries and verified attachments. If a file cannot be downloaded or verified, the move stops before changing the source. A project can be reparented only within its current account. In manual ordering, drop a task relative to its neighbors to keep that position. If the drop is between tied positions, renumber just the destination sibling group in the same undoable action. In sorted views, a supported drop can update the grouping field while the selected sort still controls order. Use explicit move actions where dragging is unavailable.

### F-013 Copy Projects and Review Conflicts

Status: **Supported**.

Copy or move a project tree to an eligible account through the project menu. Copies and moves between sync accounts use fresh IDs and retain the sections, task hierarchy, time entries, and attachment bytes. Moving a project to **This Device Only** keeps its IDs and verifies every attachment before saving the move. An unavailable or corrupt file stops the move and leaves the original in its account. Connected app links and defaults that point into the moving project can block the transfer and are reported. The shared-list review is a separate workflow. When it offers a private copy or merge, review the source and destination before saving. A private copy gets independent IDs, while a merge brings in missing or newer task records. If a reviewed list changes before saving, review it again before retrying.

### F-014 Labels and Priorities

Status: **Supported**.

Create, rename and recolor labels and assign any applicable combination to a task. Open a label to see matching tasks. Removing a label also removes its task references. Undo restores those references. Set priority to P1, P2, P3, or P4, where P4 is the ordinary default. The priority is available in task fields, lists, filters, and priority grouping. Labels and priority changes leave unrelated task fields in place.

### F-015 Inbox, All Tasks, and Completed

Status: **Supported**.

Open Inbox to see its tasks, All Tasks to browse beyond that project, and Completed to review finished tasks. A connected account's tasks can be narrowed by source in the relevant views. In list views, open a row for details and use completion or the row menu without leaving the view. On a touch screen, swipe an editable task row right to complete it or left to open the due date picker. The row menu also offers scheduling. In the mobile layout, pull down from the top of the task view to sync connected accounts. A progress indicator stays visible until the refresh finishes. This action is available when at least one account is connected. Returning to another main page resets that page's reading position to the top.

### F-016 Today and Upcoming

Status: **Supported**.

Today groups overdue work and today's work. Home settings let each device reorder or hide Overdue, Today, Next Days, Timer, Habits Due and Sync, with a 3-, 7-, 14- or 30-day Next Days horizon and seven days by default. Optional sections depend on their available data. Upcoming organizes dated open tasks by day and can display dates without tasks. An undated task belongs in suitable list views and does not appear as a dated calendar occurrence.

### F-017 Delayed Start and Visibility

Status: **Supported**.

A start on a future local date can keep an open task out of active lists until that day. A start time later today still belongs to today's active date. Views that offer Show Future Tasks can include them immediately. In tree presentations an excluded parent can keep its descendants out of the tree until the parent is visible. This visibility choice leaves the saved task and its schedule intact.

### F-018 Scope, Group, and Sort

Status: **Supported**.

Applicable views can narrow tasks by source, project, label, priority or completion, and choose list presentation, grouping and sorting. Project subtree scopes include descendants when requested. Manual order remains available. Date and estimate sorts put absent values last. A task with multiple labels can appear under multiple labels when grouped by label, and editing any presentation updates the same task. Options are saved per applicable view on the device.

### F-019 Boards and Drag-and-Drop

Status: **Supported**.

Switch eligible task lists to a board and group by available fields such as date or priority. Project section columns show the actual project sections. Moving a card to a new editable column updates the property represented by that column, such as its section, due date or priority. A supported card drop in manual order also changes position. Open the task afterward to see the new property. Completed, filtered-out and permission-restricted rows follow the view's applicable visibility and edit rules.

### F-020 Calendar Navigation

Status: **Supported**.

Upcoming offers calendar presentations with week, month and year navigation, date selection, and a task list for the selected period or day. Change periods, return to the current period, and see the calendar week beginning on Monday. The year overview indicates relative day activity. An empty date keeps an available place in the calendar. Dropping a dated editable task onto a day updates its due date, preserves an existing time and shifts related start information by the applicable scheduling rule. Keyboard controls and labeled buttons provide date navigation without dragging.

### F-021 Project Repeating Tasks on the Calendar

Status: **Supported**.

The calendar can display future occurrences of a saved recurring task without creating separate task records. Occurrences respect the selected range and recurrence end, with a projection limit of 1,000 occurrences. Completing the real occurrence advances the task. The actual occurrence can be moved to another day while future occurrences are visible. Dragging a projected occurrence leaves the schedule unchanged.

### F-022 Search Tasks and Navigate Results

Status: **Supported**.

Search matches words across task titles, descriptions, and labels, ignoring case and accents, and can surface matching navigation targets. Open a task result for details or choose a navigation result to go to it. Recent search history keeps up to eight unique entries, newest first. History is kept on the device and disabling it clears the existing entries.

### F-023 Saved Filters and Builder

Status: **Supported**.

Build a filter visually or write its expression. Save it with a name, open it from the filter list, and organize or favorite it there. The visual builder supports straightforward combinations and offers autocomplete. Expressions the builder cannot represent remain editable as text. Unfinished expressions report errors, and a reference to an unknown name reports the problem and matches no tasks for that name. Deleting a filter also clears its saved view options.

### F-024 Filter Logic and Limits

Status: **Supported**.

Combine predicates with parentheses, negation `!`, AND `&`, and OR `|`, in that precedence order, or use commas for separate panes. A filter is at most 2,000 Unicode characters and at most 32 levels of nesting. The implicit task scope is open unless the expression contains a completion predicate. Filter by task or project attributes, dates, recurrence, text, relationships, and time. Names compare case-insensitively. `#Work` matches the exact project, `##Work` includes descendants, `/Planning` matches a section, and `@Calls` matches a label. A timed task due earlier today qualifies as overdue when evaluated after its time.

### F-025 Scheduling Dates and Times

Status: **Supported**.

A task can have a date-only or timed start and due date, or neither. Pick a date and add an optional time in its schedule controls. Clearing a time keeps the date. Select common dates or a custom date, and reschedule from the editor or calendar where available. Taskies-native dates and due times are local wall-clock values. Moving a task to a new day preserves its existing due time and moves its relative start by the same date change. Undo restores scheduling fields.

### F-026 Configure Recurrence

Status: **Supported**.

A repeating task sets a due date and a recurrence rule. Use presets or set an interval and ending condition. Represent supported rules in minutes, hours, days, weeks, months and years, including supported weekday and monthly positions. Intervals and occurrence counts are 1 through 10,000, and a rule can end by count or date. A repeating draft without a due date receives a seed date. Rules can advance from the scheduled due time or from completion, as with `every!` in capture.

### F-027 Advance and End Recurrence

Status: **Supported**.

Complete the current occurrence to roll the same open task forward, keeping its identity, description and attachments. Scheduled rules advance from their due slot, including missed slots. Completion-relative rules base the next interval on when completion occurred. Day-or-longer rules keep their local time of day where applicable. Month and year rules use valid calendar days. Start dates and applicable explicit reminder dates shift with the occurrence. A rule reaching its end closes the task. Complete Forever closes it and clears the recurrence. Undo restores the previous occurrence's dates, count, and task state. Habit calendar and streak history belong to the optional Habits integration.

## Time, Alerts, and Capture

### F-028 Estimate Work and Run Timers

Status: **Supported**.

Add an estimate using minutes or a duration such as `45m`, `1h 30m`, or `1:30`. Estimates are 1 to 60,000 minutes. Start timing from the task and see elapsed time. Pause freezes elapsed time, and resume excludes time spent paused. Stop records an eligible session. With single-timer mode, starting another timer ends the previous one. When parallel timers are enabled, more than one task can run at a time. The task details and active timer controls show the saved state.

### F-029 Maintain Time Entries

Status: **Supported**.

Add manual time entries to a task and edit or delete saved entries. A manual entry can be at most 24 hours and its note at most 1,000 characters. A change updates the task's spent total and reporting. Moving a task retains its entries. Deleting a task also deletes its time entries, with undo restoring them when available.

### F-030 Read and Export Time Reports

Status: **Supported**.

Open Time to see running timers and recorded work. Select a day, week or month and navigate to prior, next or current periods. Reports chart time by day, group detail by task, project or label, and split a session crossing midnight at the local day boundary. The period, grouping, and selected date stay in the report address for reloads and shared links. Unrecognized values use the current week, task grouping, or today's date for their respective setting. Export the selected report as CSV. The report engine limits a single range to 400 days.

### F-031 Plan Reminders

Status: **Supported**.

An open task can remind at a start, due time, a lead time before due, one or more explicit local date-times, a recurring reminder interval, or an overdue reminder. Due lead time extends up to 30 days. Date-only start or due reminders use the configured all-day time, initially 09:00. An explicit alert can be used on an undated task. A completed task stops producing active alerts. Recurrence advances reminders with the next scheduled occurrence where applicable. Sources that carry a more limited reminder format synchronize those supported forms and retain other reminders as device-local where implemented.

### F-032 Handle Reminder Notifications

Status: **Supported**.

Native notifications support opening the task, completing it, dismissing it, or snoozing it. Standard snooze is 15 minutes. Native snooze options include one hour, tomorrow at the all-day time, and a custom future time. Snooze is per device and preserves its deadline across an Android restart or time-zone change. Acting on an obsolete notification does not complete a later occurrence. Browser alerts are scheduled while the app is open. They use the service worker when available, with the browser Notification API as a fallback. Selecting an alert opens its task. Browser alerts offer no other task actions. Reminders Settings reports when the browser cannot deliver notifications.

### F-033 Reminder Platforms and Permissions

Status: **Supported**.

Android schedules eligible alerts with the OS, refreshes on reboot and clock changes, and can preserve alerts while the app is closed. Android permission and platform-version restrictions govern notifications, exact alarms, lock-screen alerts, and full-screen continuous delivery. The app explains permission states and can open applicable system settings. Linux uses desktop notifications and a running app or tray process. Desktop reminder settings include **Start Taskies When You Log In** so the app can start automatically when the user signs in to the desktop session. Desktop and browser checks occur on a periodic tick. Continuous modes use platform-specific delivery and stop when handled or after their allowed window.

### F-034 Quiet Hours and Daily Summary

Status: **Supported**.

Choose device-local quiet hours to defer eligible notifications. Windows that pass midnight are supported. When the quiet window ends, the app issues eligible deferred reminders and uses the most recent missed occurrence for a task instead of replaying its entire backlog. Daily Summary can show open due and overdue work once per local device day and stays quiet when there is nothing to summarize. Selecting the browser summary opens Taskies. Snoozed notifications retain their own deadline.

### F-035 Linux Desktop Quick Capture

Status: **Supported**.

Open focused capture from the global shortcut Ctrl+Shift+Space, the tray's Add Task action, or `taskies --capture`. The desktop popup appears over the current work and Enter applies normal capture syntax and defaults. Escape or an outside click hides the popup and keeps unsubmitted text for the next opening. Save failure preserves the user's input and reports the failure. A successful local save returns the user to the previous work. If no save response comes within five seconds, the window reports the failure and keeps the text. On Wayland the desktop environment can bind the CLI when it reserves the global shortcut.

### F-036 Android Quick Capture

Status: **Supported**.

Add the home-screen Quick Add widget or Quick Settings tile. Tap it to open a focused field, enter text and press Enter, or leave the field with Back to cancel. A locked Quick Settings entry requests unlock. Successful submission captures the text and timestamp for the local queue, dismisses the focused window and gives feedback. The app processes pending entries during eligible foreground or background work, so relative dates use the time of capture. Each entry has a task ID. A failed save stays queued, and a retry after the task saved but before acknowledgement uses the existing task. Sync status distinguishes local capture from remote delivery.

### F-037 Android Task List Widgets

Status: **Supported**.

Add native Today, Upcoming, Inbox or Project widgets. Today shows open overdue and due-today work. Upcoming shows overdue work and the next seven days. Inbox and Project widgets show open top-level tasks while respecting eligible section and future-start visibility. A widget displays up to 50 tasks and can show a larger total. Each widget keeps its own selection. Android 12 and later can change the selection on an existing widget. A widget configured for a deleted project falls back to Today. Widget lists use system light or dark appearance and resize in both directions.

### F-038 Android Widget Actions

Status: **Supported**.

Tap a widget title to open its list, a row to open task details, and Plus to enter capture with the selected context. A completion can hide the row immediately and queue the ordinary task completion operation. Processing checks the task still exists and is open. A recurring tick applies the normal recurring rule only to the due date and time captured at the tap. The queue keeps an action until it receives an acknowledgement for that entry. The widget and app refresh when the new state is available. Android controls redraw and background execution intervals, so queued changes can stay pending until the runtime can process them. The widget redraws about every 30 minutes, but a new day’s task list depends on the app publishing a fresh snapshot.

## Navigation and Presentation

### F-039 Desktop and Mobile Navigation

Status: **Supported**.

At desktop widths, use the sidebar to reach main views, sources, projects, filters, labels and Settings while keeping the active list visible. At phone widths, the main destinations are reachable from bottom navigation, with the remainder available through Browse, and task details and menus use the available sheet width. A labeled back action returns from subordinate pages. With several sources, the sidebar labels local projects Local, omits the empty local group, and allows each shown group to collapse independently.

### F-040 Keyboard and Accessible Controls

Status: **Supported**.

Common browser and desktop actions have keyboard shortcuts documented in Keyboard Shortcuts, which uses multiple columns when space allows. In-app Quick Add, search, and task navigation have keyboard entry points. Escape closes an eligible dialog or popover. Labels, focus indicators, and keyboard alternatives identify actions that would otherwise depend on icons or dragging. Mobile menus adapt to the available width.

### F-041 Display Preferences

Status: **Supported**.

Choose System, Light, or Dark appearance and supported accents. The interface adapts to display density, screen width and reduced-motion preferences, and the palette is checked against the app's contrast targets. On touch screens, common controls allow larger targets, including the completion checkbox. Presentation choices are device-scoped when documented as appearance or view preferences. Application headings use Title Case.

### F-042 Loading, Error, and Empty States

Status: **Supported**.

The startup shell offers a centered loading indicator, and main routes provide feedback for loading, empty, or failed operations. A missing task or destination can return to a usable view. Error feedback leaves the rest of the interface available where possible. Background account sync and the date and task views display their own status, so waiting on an account does not imply that locally available tasks are missing.

### F-043 Protect Task State Across Tabs

Status: **Supported**.

Multiple tabs of the same browser can work with the same local workspace. Updates check the durable record and can reject a stale edit to protect fields saved elsewhere. Destructive operations can ask again if their affected records changed. Open title, description, and estimate fields follow changes from sync until the user types. Keeping a field open or leaving it untouched does not write an older value. Pending edits survive layout changes, reload, and closing the app when local browser storage is available. If the edited field changed elsewhere, users can save their edit or use the latest value. When a local write fails, the app reports the failure and keeps the draft. The remaining stale-child case is covered by F-009.

### F-044 Contextual Desktop Task Composer

Status: **Required**.

Selecting Add Task in the Inbox, Today, or another editable destination view opens the desktop creation panel on the right. It uses the same layout, typography, and field controls as editing. The panel keeps the current list visible and preselects the relevant view context. Both date and time remain easy to adjust. Save creates one task, and closing an unsubmitted panel leaves the list as it was. The keyboard or global Quick Add command remains the separate single-field workflow described in F-003.

## Accounts and Access

### F-100 — Local Workspace Without an Account

Status: **Supported**.

People can create and use a workspace without signing in, connecting a server, or making a network request to open it. The browser stores workspace data in IndexedDB. Installed apps use SQLite. Local records, including edits made while offline, belong to the device until explicitly transferred or restored. Sync and remote integrations are optional.

### F-101 — Independent Connections and Local Ownership

Status: **Supported**.

One device can connect multiple sources, including multiple Taskies accounts on the same server. A local connection has its own ID, display name, ordering, credential storage, cursor, and pending changes. Taskies verifies the server’s immutable user ID and refuses to turn an existing connection into a different account through sign-in. Reauthentication keeps the existing cursor, records, pending edits, and per-account vault state. Add a separate connection to use a different account. An incoming record cannot take ownership of a local record or a record already brought in by another connection.

### F-102 — Selecting Where Workspace Data Lives

Status: **Supported**.

The canonical Inbox and unassigned projects are local. Projects and their descendants follow the source selected for the project. The default source applies when creating a project and does not transfer existing projects. A designated Home Account can sync labels, saved filters, view options, and supported settings to another device. Only a Taskies or WebDAV account supports that role. When a device chooses its Home Account, the account's existing records take precedence. The device reads the account first, then initializes only records that are still missing. Home Account and default source are independent, including when the choices have the same display name. Device-specific routing information stays on the device.

### F-103 — Removing and Reconnecting a Source

Status: **Supported**.

Removing a connection offers to keep its records locally or remove those records from the current device. Before removing local records, try to sync the connection. Count any remaining unsent changes or files and require a second confirmation. If another tab saves an unsent change before removal commits, review the new change before discarding it. The removal itself affects only this device and keeps the remote account. The last sync can publish pending work. Other connections and their records are preserved. Signing out or losing a session blocks network operations for that connection while preserving records, pending edits, and the option to sign in again. A visible error identifies the connection affected. A failed connection can be retried independently.

### F-104 — Server Setup and Registration

Status: **Supported**.

The first administrator uses the server’s setup token with password, or with OpenID Connect or an email code if password sign-in is disabled. The operator may set a token of at least 16 characters. Otherwise the server generates one and logs it once. Operators choose enabled sign-in methods and whether later registration is closed, pending administrator approval, or open. Approvals apply to applicable password, email, and OpenID Connect registrations, and each method has its own server policy. Pending applicants can request approval and provide contact information and a note. Administrators review pending accounts and can approve or deny access. When email approval requests are enabled, decision links last seven days by default, with default mail limits of 20 requests per hour overall and three per hour per requesting IP address. Automatic access depends on server configuration.

### F-105 — Password Sign-In and Change

Status: **Supported**.

Taskies uses RSAuth OPAQUE. The password stays on the device. Browser derivation runs in a worker, and the client binds the proof to the connected server’s origin. A successful sign-in remembers a device proof per server and username to protect a recognized device from remote guessing lockouts. The proof alone cannot sign in. The default minimum for new passwords is 15 characters, configurable from 8 to 64, and the application accepts at most 256 UTF-8 bytes. Changing a password can require a second factor, revokes other sessions and sign-in passkeys, and updates an enabled password vault slot when the vault is open. An operator can rotate the OPAQUE setup and let accounts upgrade their registration at successful sign-in without a second password prompt. A failed update retries on a later sign-in.

### F-106 — Email Sign-In, Recovery, and Abuse Protection

Status: **Supported**.

A configured server can send an eight-character sign-in code displayed as two groups of four or a single-use sign-in link. By default, mail is limited to five sends per address per hour and 30 requests per client IP per hour. The default lifetime for both is 15 minutes, configurable from 1 to 60. The browser discards a link’s token from the address bar, shows a confirmation, and sends it only to the server for which that browser initiated the request. When the operator keeps the default CAPTCHA policy enabled, the app renders RSAuth’s ALTCHA challenge before sign-in and recovery email requests, and works with the selected server rather than a hosted widget vendor. Password recovery exchanges the emailed code or link for enrollment and establishes a new password under the server’s policy. A same-origin recovery link can work in a new browser if the selected server advertises recovery. A cross-origin recovery link needs the requesting browser, and a code can be entered in the original flow. Only confirmed addresses receive recovery mail, and the public recovery response does not reveal whether an address is enrolled. A lost connection during enrollment can be retried while the client retains the redeemed enrollment. Recovery ends previous sessions and sign-in passkeys. Account sign-in recovery and recovery of encrypted data are separate. An operator can send enrollment links through applicable administrative controls.

### F-107 — OpenID Connect Across Web and Installed Apps

Status: **Supported**.

A server can delegate sign-in to its configured OpenID Connect issuer, such as Authelia. The browser uses authorization code with PKCE and checks returned state. The provider’s nonce is bound to the selected Taskies server, and a completed flow returns to the intended account setup or sign-in. Installed clients open the provider in the system browser. Desktop uses a one-use loopback listener with a 15-minute window, and Android returns through the server’s app-link redirect. Sign-in requires the issuer and server origins to be valid and trusted by the clients, and the registered redirect URLs to match the deployment.

A same-origin web deployment can also expose **Sign In With Single Sign-On** when the reverse proxy authenticates the browser through a portal. The proxy strips untrusted identity headers and forwards only its trusted user and display-name headers. The API accepts the exchange only from a configured forward-auth proxy and returns a normal Taskies session. The issuer name and forwarded account identifier determine identity. The same person signing in through OpenID Connect and forward auth has distinct accounts. Native and tool clients use a compatible method independently.

### F-108 — Second Factors and Sign-In Passkeys

Status: **Supported**.

An operator can enable second factors or require enrollment for designated roles. Password and email sign-in can ask for a six-digit authenticator code, a single-use recovery code, or an available supported browser security-key factor. Required enrollment can show the authenticator’s setup key and a client-rendered QR code. Challenge expiry, rate limits, and restarting sign-in preserve normal account access rules. Supported browsers can use discoverable passkeys when enabled by the server. A user-verified passkey can obtain a session without a separate second challenge. The ceremony expires after five minutes. Signed-in users can manage their authenticator and security-key enrollments and recovery codes. Changing or removing a factor ends other sessions and revokes personal access tokens by default. An operator can let the account choose whether to revoke these tokens. Keep another enabled sign-in method before removing the last passkey or verified address. A browser’s sign-in passkey and an encryption vault’s security-key slot are separate enrollments. Native clients without the supported WebAuthn path offer compatible methods.

### F-109 — Sessions and Account Boundaries

Status: **Supported**.

A supported sign-in results in a server-scoped RSAuth session. The application sends the session bearer only to the connected server, and the Taskies API scopes calls by the authenticated account. Default session lifetimes are 30 days sliding and 90 days absolute, configurable by the operator. Password proofs, OpenID Connect challenges, and WebAuthn inputs are bound to the intended server. By default a password lockout starts after five failed attempts, lasts 15 minutes, and doubles to a cap of 60 minutes. Recognized devices have their own counters. Default sign-in failure limits are 30 per client IP per 15 minutes and 60 public auth requests per client IP per minute. The API rechecks the session after a non-streaming request body and before accepting an upload. F-221 specifies request and response timing. Sign-out and account removal clear that connection’s saved session material according to the platform.

### F-110 — Account Administration and Credential Policy

Status: **Supported**.

An active administrator can browse accounts 25 per page, view pending, disabled, locked and active states, approve, enable, disable, unlock or delete accounts, remove email or reset a second factor, invite a standard user, and issue new password enrollment. An invitation or reset is for the selected account. Registration gates, approval requests, invitation and enrollment links, account roles, allowed authentication modes, provider settings, and mail delivery are operator controls. Existing established users keep their distinct account identity when their verified details change. Users can manage supported credentials and account settings for their own account. Admin rights do not bypass the access mode of a device-only vault.

### F-111 — Preserve Unreadable Encrypted Records

Status: **Required**.

An account uses the RSAuth vault and list key rings with the same sealed record and file formats for either access mode. If keys or records cannot be read, the client preserves encrypted data for recovery. Portable import and account reset are explicit actions.

## Account Encryption and Recovery

### F-112 — Encrypted Data and Default Server Access

Status: **Supported**.

Every Taskies API account starts with the same encrypted record and file format. By default, the account permits the server to open signed-in data and perform authorized work. A normal first sign-in requires no separate encryption password. In **Who Can Open My Data**, the **Enable End-to-End Encryption** switch changes access to the user’s devices. An operator can offer that choice by default to new accounts, which then need an unlock or recovery method before the first sync.

### F-164 — Rename the Encryption Switch

Status: **Required**.

Use **Enable E2EE** as the account switch label. Turning it on starts the existing key and recovery confirmation flow. Turning it off starts the existing server access confirmation. Keep the current account and access state if the user cancels. This is the approved wording for the same access controls, while the reviewed UI still displays **Enable End-to-End Encryption**.

### F-113 — Vault Identity and Verification

Status: **Supported**.

RSAuth manages the vault, key recovery and sharing protocol. Each device remembers verified vault state per server and account, verifies the vault header and retired keys before accepting changes, and keeps its last verified data if a server returns inconsistent or malformed state. Verification applies to sealed records under their expected identity, the account key ring and account backup restore using the current or verified retired keys. A device rejects a rollback behind vault state it has already verified. A fresh device relies on the current vault unlock and verified sharing presented at setup. Portable backup checks are separate (F-154). Plaintext DAV-based accounts are available only while local Taskies API connections allow server access. With end-to-end encryption, device-only vaults require an existing unlock method to open on another device.

### F-114 — Device Key Storage

Status: **Supported**.

Installed clients use the system secret store for vault keys when available and keep keys in memory for the run when it is unavailable. The browser keeps per-account wrapped, session-bound key material. Signing out one account does not clear another account’s saved key, even on the same server. Inaccessible local credentials and vaults can pause sync without overwriting them or discarding pending edits. An unlocked device or browser can read the data it has opened, including locally cached records.

### F-115 — Recovery Key, Passphrase, and Password Slot

Status: **Supported**.

Enabling device-only access offers a recovery key to save and confirm. An open account keeps at least one recovery key and can add supported vault unlock methods. A password-based account may use its verified sign-in password in a vault slot. The RSAuth OPAQUE export key is used locally for that slot and is neither transmitted nor persisted. Resetting the login password restores the ability to sign in. Recovering encrypted records still requires an available vault method. A password change or OPAQUE setup rotation on an open device can update the slot. Keep a separate recovery method in case the login password is reset. A replacement recovery key is shown before any vault change. The old recovery keys remain usable until the person confirms the new one has been saved and activates it.

### F-116 — Approving Another Device

Status: **Supported**.

Sign in on both devices. On the locked device start **Open From Another Device**. On the open device choose **Approve Another Device** and scan the QR code or enter the transfer code. The code expires in four minutes, and both devices need full sessions at the same configured public origin. The server relays an encrypted approval and the displayed code stays on the devices. Without an unlocked device use a recovery method.

### F-117 — Security Keys and Encryption Passkeys

Status: **Supported**.

A supported WebAuthn PRF security key or passkey can protect a vault slot. Enrollment on an open device asks for user verification, checks that repeated evaluation opens the slot, and refuses hardware without PRF. Unlock uses a registered credential bound to the current hostname. The secret returned by the authenticator stays on the device. Users can remove slots and register separate slots for distinct relying-party hostnames. Android’s Credential Manager uses the account server hostname and needs its Digital Asset Links. Linux and macOS installed clients provide other unlock methods. Compatible Android hardware keys, Windows WebView2, and individual authenticators remain platform-dependent.

### F-118 — Changing Access Mode and Rotating an Exposed Key

Status: **Supported**.

Choose an available recovery method before closing server access. Moving to device-only access rotates the data key. An unlocked device can replace its key after exposure and resume rewriting encrypted records after an interruption. The attachment files keep their existing bytes. The account gains a new sharing key, and some password and security-key slots need to be enrolled again. Verified retired keys can still open eligible old records. To enable end-to-end encryption or replace a key, prepare a replacement against the verified current key ID and epoch. Present its recovery key and require acknowledgement that it was saved. Complete recent sign-in and applicable second-factor confirmation before committing. Cancelling the review or detecting a changed key ID or epoch leaves the current data and access in place. Reopening access to the server adds server access to the existing key. It keeps the key and ciphertext. The confirmation warns that the server can read the account's tasks, notes and files. F-145 describes the shared-content consequence.

### F-119 — Start Over and Unrecoverable Data

Status: **Supported**.

**Start Over** deletes the account’s synchronized data and vault state, including server backups and owned lists shared with others. Show the destructive effect, require confirmation and recent sign-in with an additional factor where required, and bind the reset to the key ID reviewed. If the vault has since changed, stop and ask for a new review. Cancelling leaves the account untouched. A user who still has an unlocked device can export first. Data encrypted only under a lost key stays unrecoverable. An operator must back up the server’s RSAuth encryption key separately from its database to recover server-openable accounts when no unlocked device or other method remains. After an intentional reset, a recovered export can enter the workspace through the explicit list import workflow.

### F-120 — Server-Visible Metadata and Authorized Work

Status: **Supported**.

Sync servers can distinguish account and record identifiers, kind, timestamps, relationships needed for authorization, encrypted envelope sizes and attachment storage metadata. Protected fields such as titles and notes are sealed. The server may open content for authorized functionality only when the account permits server access. Milestones link edits on Taskies use that access. Switching to end-to-end encryption pauses those edits and keeps the linked data. Hosted MCP is likewise limited to server-openable data under its own grant, while a locally opened client can use an eligible vault method. A key upgrade must maintain these boundaries.

### F-121 — Encryption Compatibility and Failing Closed

Status: **Required**.

Continue using one RSAuth-backed encrypted format across the two access settings. Authenticated devices and eligible authorized jobs use the same application rules. Protect existing records if decryption, key history, list binding, or account identity cannot be verified. Do not add a plaintext fallback, custom cryptographic format, or a recovery mechanism competing with RSAuth. A completed key rewrite does not authorize the server to reopen device-only content or accept changed records under a stale key.

## Synchronization

### F-122 — Durable Offline Edits

Status: **Supported**.

Store each local mutation, its durable sync outbox item and related file metadata atomically. Devices can continue editing while signed out, offline, waiting for an unlock, or unable to reach their provider. An acknowledgement for an earlier revision cannot clear a newer revision of the same record, including changes made in different tabs. A record restored with an older timestamp is kept locally and queued when it is an intentional change. Invalid startup rows retain quarantine and available file bytes for explicit repair.

### F-123 — Sync Triggers, Retries, and Backoff

Status: **Supported**.

Run when a connection opens, when the app comes online or returns to focus, every five minutes while active, and after the roughly two-second debounce for local changes. **Sync Now** also runs on request. Rate limits with `Retry-After` pause automatic retries and retain queued work. An invalid session marks that connection signed out and requires reauthentication. Failure of one source does not prevent other sources from running.

### F-124 — Android Background and Installed Client Ownership

Status: **Supported**.

Android schedules work around every 30 minutes under network and battery constraints and can request a run roughly 15 seconds after leaving the app or coming online. WorkManager does not run after manual force stop until the app is opened, and Android may delay work. A background run has a five-minute budget, yields storage ownership to the foreground app and pauses locked credentials. It is skipped when there is no eligible account. DAVx⁵ task access runs only while Taskies is open. Browser syncing needs the application environment to run, and desktop background work depends on the application or tray process.

### F-125 — Taskies API Transport and Limits

Status: **Supported**.

Exchange sealed records, version checks and tombstones through the authenticated Taskies sync API. A push contains at most 500 changes and the request at most 16 MiB. A record’s JSON can occupy at most 256 KiB. Record IDs contain 1–200 characters with no control characters. The default per-owner storage budget for records is 256 MiB. Record timestamps are integer milliseconds from the Unix epoch through the end of year 9999. A pull returns at most 1,000 records or about 1 MiB before the next cursor, with an allowance for a historical record to progress on its own. The client commits its cursor only with the accepted changes and validated keys.

An authenticated caller can ask for the highest owned sequence and counts of live records by kind. A separate API operation permanently clears the caller's records and tombstones only with explicit Boolean confirmation. Missing or false confirmation leaves data intact and returns a validation error. On success it returns an empty success response (204), and status reports sequence zero and empty counts. Clearing these records keeps the account and its vault. **Acceptance.** With two live labels, check the count, submit a false confirmation, and check the same count. Submit a true confirmation and check the empty status. No other account changes. A server that enables RSAuth read credentials lets an account monitor its highest owned sequence and per-kind counts through a revocable read credential. Data, vault, sharing and write routes require a session.

Taskies clients split large pending queues by both record count and encoded request size. A set of edits larger than the server’s request limit is sent as multiple requests, each no larger than 16 MiB. A record above the 256 KiB encoded limit stays on the device with a sync warning. A server-refused change stays queued and its warning persists until the change is resolved.

### F-126 — Conflicts and Validated Deletions

Status: **Supported**.

A Taskies record with a matching base version can update. If another writer changed it first, a later timestamp can win and older or equal conflicting changes retain the server copy. A guarded create-if-missing can recreate an absent owned record when there was no base and there is no tombstone. A bad or unopenable response preserves a good local copy and pending edits. A valid tombstone represents deletion. Provider-specific tombstone and deletion rules are separate.

### F-127 — When an Edit Wins Against a Deletion

Status: **Supported**.

If an edited task survives a concurrent Taskies deletion, recover the minimum needed project, section, and task ancestors from available records along with attachments and time entries deleted in the same operation. Keep explicit independent deletions. A task without a recoverable parent becomes top level. For example, editing an existing child while another device deletes its parent can bring back the ancestor needed to display the child, while leaving unrelated deleted children gone.

### F-128 — Recovery After a PostgreSQL Restore

Status: **Supported**.

When the server sync history changes, clients read the restored history from the start. They can resubmit their own previously confirmed records still present on the device that are absent from the restore, including files with verified local bytes. Existing restored records and tombstones take precedence. Device-only accounts require confirmation and unlocking before restored data is accepted. **Review Restored Sharing** shows each affected list and resolves member names from current server access. An unavailable list keeps its stored member IDs visible and does not prevent other lists from showing names.

### F-129 — Supported Source Formats and Setup

Status: **Supported**.

Taskies API exchanges the full Taskies record format, encrypted. CalDAV uses VTODO collections. EteSync uses the Etebase 2.0 VTODO model. WebDAV uses a dedicated folder containing Taskies records and files. DAVx⁵ on Android exposes tasks already synchronized into compatible Android providers. Direct DAV uses HTTPS, with HTTP allowed for loopback development. Browser connections require the DAV endpoint to allow the application’s origin, methods and headers and expose the headers required for conditional requests. These providers have different supported fields, sharing rules, and attachment behavior. CalDAV, EteSync, and DAVx⁵ show **Untitled Task** for a blank title and at most 500 characters for an overlong title. Editing unrelated fields preserves the provider’s original title. A valid correction from the original account and list can recover a task previously hidden for its title, provided there is no pending edit.

### F-130 — CalDAV Discovery and Project Mapping

Status: **Supported**.

Discover task calendars and connect a selected collection as a project. A CalDAV account can connect more calendars. New projects and subprojects each use their own VTODO calendar. Taskies can apply project name and color to the collection, while an external collection rename does not silently rename the local project. Stopping sync leaves the calendar and converts the project’s current contents to local. Moving a project to local sends remote task deletions, with the emptied calendar left on the provider. Follow DAV references only when they stay under the verified origin, including effective port. While CalDAV is connecting, the Add Account action is disabled. A connection is refused if the same sign-in already has one of the selected calendars on this device.

### F-131 — CalDAV Task Mapping and Round Trips

Status: **Supported**.

Map a VTODO `UID` to a task within its own account and calendar. Map title, notes, due and start to `SUMMARY`, `DESCRIPTION`, `DUE` and `DTSTART`. Reference a parent in the same calendar by `RELATED-TO;RELTYPE=PARENT` and its UID. Use `CREATED`, `LAST-MODIFIED` and `COMPLETED` for the corresponding timestamps. Keep `X-APPLE-SORT-ORDER` as an integer for a Taskies-created resource or when the resource already has it. Preserve exact order across Taskies devices with `X-TASKIES-SORT-ORDER` when needed. Honor a newer integer position from another CalDAV client when its integer differs from the rounded Taskies position. Sections, files, estimates, time tracking and completion-relative recurrence stay on the device.

| Field | Observable CalDAV behavior |
| --- | --- |
| Dates | Preserve all-day values as dates. Show recognized UTC or IANA-zone timed values in the user's zone. Write changes in the original time form, including UTC, TZID or floating. New timed values use the known user zone and include offset changes from a year before through five years after the date. Unknown zones and values without a configured zone can float. |
| Priority | Write P1, P2, P3 and no priority as 1, 5, 9 and absent. Read 1–4 as P1, 5 as P2 and 6–9 as P3. |
| Categories | Match a label name case-insensitively after changing spaces to hyphens. Use a deterministic `caldav-<name>` ID for an unmatched category. |
| Completion | Write `STATUS:COMPLETED` with `COMPLETED`. Ordinary open status is `NEEDS-ACTION`. Read `IN-PROCESS` and `CANCELLED` as open and preserve them while open. If a resource has `PERCENT-COMPLETE`, set it to 100 on completion and remove it on reopening. |
| Recurrence | Map representable `RRULE` values. Leave unsupported rules intact until a deliberate replacement, including rules without a due date and minute/hour rules without a due time. Complete a supported repeating task by advancing the same VTODO. Preserve exception components with `RECURRENCE-ID` and map the master component to the task. |

Keep unknown properties, unsupported alarms and other clients' extensions. An unchanged Taskies projection produces no upload. **Acceptance.** Edit the title of a cancelled task with an unknown RRULE, a foreign alarm and a zoned due date. The other properties survive the round trip. Two resources that share a UID in different calendars remain two distinct tasks.

### F-132 — CalDAV Concurrency and Missing Resources

Status: **Supported**.

Use ETags for conditional writes and retry conflicts against the newly read record. A listing alone cannot prove deletion, so fallback checks missing resources using multiget and only deletes a local record after a confirmed `404`. The fallback limits deletion checks to 100 per run and preserves the previous marker until the backlog drains. A temporarily inaccessible resource keeps its record and edits while other resources can progress. Abort a calendar read on invalid, duplicate, or missing results that prevent a consistent decision. A full report after an expired sync token waits for its final page and confirms missing resources before removing local tasks.

### F-133 — CalDAV Reminders and Provider Bounds

Status: **Supported**.

Read compatible foreign alarms without copying them into the private reminder list. New Taskies tasks and explicit edits can write timed DISPLAY alarms using VALARM, relative to DTSTART at start or DUE at or before due. Write the `X-TASKIES-REMINDER` marker and remove only a matching unchanged Taskies alarm. Preserve all unrelated lines on a reminder-only update. Ring once for identical supported triggers. All-day default reminder time, overdue repeats and sound settings stay local. A cached malformed event or expired reminder does not generate new notifications. The default DAV request window is 30 seconds for CalDAV. Provider authorization, discovery and task-list support are required.

### F-134 — EteSync Account and Collections

Status: **Supported**.

Connect an Etebase 2.0 account and synchronize its accessible task collections as VTODO projects. Account password derivation runs off the interface thread without storing the password, using the Etebase protocol’s 256 MiB Argon2id work. A saved main key and account key can renew an expired session. A changed server password requires signing in again. Pull list renames, removal and departure. Sections, time tracking and files stay local. An edit queued for a read-only collection remains pending with a warning.

A task moved between EteSync projects is written to the destination before its old copy is removed. If a connection drops between the two writes, the move remains queued and the next sync finishes it without creating another destination copy. A concurrent change in the original list leaves the original in place and shows a warning. If a first upload is interrupted after the collection is created, retry uses the same collection and keeps the original project and its local sections. Renaming or recoloring a collection preserves its description and other metadata.

### F-135 — WebDAV Requirements and Record Format

Status: **Supported**.

Use an existing writable Class 2 WebDAV folder dedicated to one Taskies workspace. It must support exclusive locks, strong ETags and conditional requests. Browser deployments need CORS for the lock and DAV methods and visibility of ETag and Lock-Token. WebDAV stores the full plaintext Taskies record and file format, which the WebDAV operator can read. Its primary manifest is `taskies-sync-v1.json`, bounded to 32 MiB, and the sync operation writes the prior valid state as `taskies-sync-recovery.json` before publishing. The default request window is 20 seconds.

### F-136 — WebDAV Recovery and Concurrent Editing

Status: **Supported**.

Keep local records and pause if a WebDAV manifest disappears unexpectedly, becomes malformed, rolls back, or is already bound as another local sync source. A conflict keeps the remote version and the pending local edit until there is a safe outcome. Validate raw file bytes by SHA-256. Dropping an attachment reference removes it from the manifest and keeps the remote bytes for recovery. A valid conditional publish protects against replacing another writer’s updates.

### F-137 — Android DAVx⁵

Status: **Supported**.

Connect an existing task list made available through DAVx⁵ with a supported task provider such as OpenTasks or jtx Board, after granting Android permissions. DAVx⁵ handles the remote calendar connection, with Taskies reading and writing the provider while the app is open. Title, notes, priority, supported date/status and recurrence data can travel through the provider. Priority values map the same way as CalDAV. Hierarchies, attachments, sections, estimates and time use local storage where the provider cannot represent them. Taskies cannot create a new destination collection or move a project into DAVx⁵. A newer, removed, or inaccessible provider record cannot silently erase pending edits. Unrelated edits preserve a repeating task’s start-only rule on the provider. When OpenTasks refuses a mix of all-day and timed dates on one task, show a warning and keep that edit queued while the rest of the list syncs.

### F-138 — Cross-Source Transfer and Verified Move

Status: **Supported**.

A cross-source transfer creates fresh destination IDs. When both sources can securely verify records and bytes, a move stages the copy first, waits for the destination to confirm it, then removes the exact unchanged source revision. A conflict, changing contents, unavailable file, or source deletion batch above 500 leaves both copies and a result to review. For example, a Taskies project with a file is not removed from its source until the WebDAV destination has all expected records and verified file data. Use copy-only when the selected providers cannot prove a lossless move, including CalDAV and EteSync paths.

### F-139 — Background Availability Promise

Status: **Required**.

Sync on the next permitted opportunity without having to reopen workload views. Surface when synchronization is asleep, waiting for network or credentials, or limited by a provider. Browser, desktop, Android and calendar provider capabilities determine the timing. Never claim that Android force-stopped work or DAVx⁵ foreground-only access synchronizes continuously.

## Shared Lists

### F-140 — Shared List Scope and Roles

Status: **Supported**.

Taskies accounts on the same server can share a specific list, its sections, tasks, and subtasks. An owner manages the list, its invitations, membership and roles. An editor can add, edit, complete, move, or delete its sections and tasks. A viewer can read them. The API checks the account’s role for changes to the owner’s records. It returns the current visible record for refused edits where permitted, and hides a list from unauthorized accounts. The Inbox cannot be shared. A nested list needs a separate invitation. A list can have up to 50 other participants.

### F-141 — Invitations and Participant Management

Status: **Supported**.

The owner looks up an active account by username or verified email before inviting it, limited to 20 lookups per 10 minutes. An account can have 1,000 open invitations, at most 100 of them from one owner, and the app shows them 20 at a time. Only the owner sees invitations still pending for the list. The recipient sees the owner and proposed role and can open the encrypted invitation to see the list name. Invitations, participant controls, and shared-list labels identify a known server account by its unique username beside its display name. Two people can both be named Ann Lee and still be distinguishable as Ann Lee (ann_lee) and Ann Lee (ann_l). A pending invitation shown to its owner keeps the username or email address they entered. Join and decline are separate actions. A recipient can decline all of an account’s open invitations in one transaction. Members see joined participants and their roles and can leave after confirming that the list and its tasks, including their time entries and attachments on those tasks, will no longer be accessible. A pending invitation, accepted membership and available list key must each be reconciled before the client uses the list.

### F-142 — List Keys, Verification, and Trust Changes

Status: **Supported**.

The account and list IDs identify one RSAuth group. The owner reserves it transactionally before the list’s first sync, and the reservation survives deletion for old backups. The first invitation uses that group’s existing key. An unlocked account can read verified cached list keys while offline. Sharing changes require a fresh server round. Participants in device-only accounts can compare sharing codes out of band. By default, a key change shows a notice and allows continued sharing with the new key unverified. The **Stop Sharing When a Key Changes** setting pauses affected owned and joined lists until the new code is compared. Delivered data cannot be withdrawn by a later change.

On a joined list, **List Cache** can save sealed proof of a complete committed copy and restore missing tasks or sections with **Repair Local Cache**. It compares all encrypted records against the saved evidence, preserves present records and pending edits, and commits only after the whole inventory verifies. The inventory is limited to 1,000 records and 1 MiB. End-to-end encrypted list owners can prepare an approved checkpoint for a member. The member must have joined the list on the device, verified the owner's sharing code and obtained the current checkpoint directly from the owner. Only a current verified group manager's approval is accepted. Missing evidence, another sharing history, changed ciphertext, new versions or an incomplete inventory leave the workspace intact. A checkpoint does not transfer membership or carry task contents.

### F-143 — Removal, Leaving, and List Key Replacement

Status: **Supported**.

Removing a member or leaving a list sends removal for those records to the affected device and leaves the owner’s copy intact. If the owner’s device can open the list, membership removal and key replacement are committed together. Otherwise removal takes effect and an authorized device completes key replacement later. Cleanup rechecks membership and outstanding invitations before commit and returns a conflict if they changed. Removed members’ later offline changes are discarded with a notice. Once a device completes a new-key sync, a changed old-key record cannot replace a current verified copy.

### F-144 — Shared Record Origin and Visibility

Status: **Supported**.

Joined records have an original list identity. Changing, moving, or deleting one requires the matching verified origin as well as the expected revision. On equal record IDs, the recipient’s own record takes precedence, followed by the list joined earliest among available shared records. When two accounts on the same device receive the same owned or shared list, it appears once under the source that applied it first. A later account may not overwrite or delete that copy.

### F-145 — Shared and Private Data

Status: **Supported**.

A shared task’s owner fields are sealed separately from shared content. Its labels, reminders and linked app state remain private to the owner. A member’s attempted changes to private labels, reminders or unknown fields do not become shared data. Time entries and attachments stay with their adding account. Account access mode controls which account's keys the server can open. Shared content is server-readable if a server-readable account can open the group, including a recipient. For content that should remain device-only, each participant's access and key trust matter. Before closing an account to the server, the initiating device must be able to open all accepted groups. Pending invitations are re-read under the new trust and require acceptance before access. Accepted groups depend on verified keys and the person's changed-key policy. Closing is intended to keep approved access through the key update. The live PostgreSQL regression verifies that a rejected rotation keeps the prior ring and accepted editor access, and that both participants can edit and sync after a confirmed rotation, an interrupted sync and the owner’s restart.

### F-146 — Separate List Imports and Matching a Restored List

Status: **Supported**.

**Import as Separate List** creates a private list in an eligible selected Taskies account with fresh list, section and task IDs. Encrypted source identities remain available to identify the list later. Old access does not authorize access to an imported list. An owner can invite the same person again. After joining and syncing, the recipient sees a comparison when an existing accessible list in the same connection has the same original identity.

### F-147 — Explicit Merge, Independent Copy, or Keep Both

Status: **Supported**.

For a matched list invitation, the recipient can keep both, merge incoming content into a list they can edit, or make a private copy with fresh IDs. The app rechecks access and revisions before applying the selected change. Matching tasks and sections use original identities, skip duplicate content and prefer the latest update on conflicts. Equal timestamps keep the destination. Changing the incoming record does not overwrite the matched destination’s private labels, reminders, and links. Distinct records stay distinct even when names match, and a record present only in the destination is kept. A view-only list may be used as incoming content while merge into it is disabled. The comparison does not automatically remove or rename either original list. Personal copies include sections and tasks, with attachments, labels, reminders, links, time, and personal settings remaining with their originals.

## Attachment Storage and Transfers

### F-148 — Local File Attachment Limits and Names

Status: **Supported**.

Attach a file from 1 byte to 25 MiB to an eligible task. Store a sanitized filename of at most 255 characters without directory or control characters, a lowercase MIME type without parameters and a SHA-256 hash. Use `application/octet-stream` for an unknown type. Store the metadata and local bytes atomically. Removing the attachment or its task retains bytes for Undo. The browser only removes otherwise unreferenced data when it can verify no other tab may still use it.

### F-149 — Attachment Preview, Save, and Handoff

Status: **Supported**.

Preview eligible files in the app and offer **Save File** when a preview is unavailable or fails. Raster formats can get thumbnails. SVG and other executable markup cannot run as active previews. On Linux and Android explicit supported image handoff checks filename, MIME type and signature before creating a temporary file. Verify downloaded bytes before returning or caching them. A request for an absent, removed or not-yet-uploaded file reports it as unavailable without creating a substitute.

### F-150 — Taskies File Transport and Storage

Status: **Supported**.

The file is a separate immutable byte object under its attachment ID. A device waits until an attachment record is acknowledged before uploading the file, and encrypts bytes under a separate key needed to open them. Verified file downloads are on demand. The server uses authenticated, account-scoped storage on disk or an S3-compatible provider. It defaults to 1,024 MiB per account for attachments. An hourly job removes files after a grace period of 24 hours by default. The grace starts when the server accepts a deletion, or when the file is written if no attachment record exists. Undo within the grace period can restore an unopened file its metadata references. Server cleanup verifies the database installation marker in its storage location. Its hourly sweep stops before deleting anything if more than half of that location contains eligible files with no database record. File size, quota and checksum failures are surfaced without silently removing the local file. API payloads use a safe download name and prevent browsers from executing returned markup.

### F-151 — Attachments Across Providers and Backups

Status: **Supported**.

Taskies and WebDAV can sync files, using their respective encrypted and plain storage rules. CalDAV, EteSync and DAVx⁵ can keep files associated with the local task without sending them to the provider. A portable backup includes eligible file bytes that are available on its device and reports remote files it omits. Server backups preserve stored encrypted Taskies attachments. File operations do not require sending attachment bytes inside ordinary sync records.

### F-152 — Transfer and Archive Processing Bounds

Status: **Supported**.

File transfers send the whole file. App archive creation and reading hold the entire archive in memory, including attachment files. Password-protected export can briefly hold both the ZIP and encrypted archive. A valid large archive can exceed the practical memory of a low-memory browser or phone. File or archive retries still preserve previous copies and validate integrity before committing.

## Backup and Restore

### F-153 — Portable Backup Contents and Selected Projects

Status: **Supported**.

Export a portable ZIP with manifest, JSON data, and available files. A full export includes supported data, settings and extensible collections under the scheme. Accounts, credentials, source connections, pending sync work and remote image URL contents are not included. A selected-project export includes specified projects, descendants, sections, tasks, time entries, attachment records and available file bytes, used labels, and relevant last view settings. Saved filters and unknown collections stay out of a selected export. An import into a different device keeps existing project account links and creates new projects locally. The home and default account choices stay on the device. Both merge and replace preserve those choices, including when the backup has no settings row.

### F-154 — Portable Archive Format and Validation

Status: **Supported**.

The manifest identifies the format, current version, data and attachment entries and their integrity. Check shapes, ISO timestamps, required entries, size and SHA-256 before presenting a restore plan. A damaging or incompatible archive remains available with an error and leaves the workspace unchanged. The pre-1.0 reader handles the current format only. It accepts up to 1,408 MiB input, 64 MiB each for uncompressed manifest and data, up to 10,000 attachments, up to 26 MiB per attachment including encryption overhead, and up to 1,280 MiB total uncompressed data and attachments. Archive contents cannot relax these limits.

A compatible ZIP puts `manifest.json` and `data.json` at its root and file bytes at `attachments/<id>.<ext>`. Deflate the JSON and non-image attachments. Store attachments whose MIME type starts with `image/` without recompression. The manifest fields are `format` with value `taskies-backup`, integer `version` with value 1, `app` with the writing app's version, UTC ISO 8601 `createdAt`, `projects` with selected IDs or null, `counts` with row counts by collection, `data` and `attachments`. The `data` entry has `path` equal to `data.json`, a byte `size` and lowercase hexadecimal `sha256`. Each attachment adds `id`, original `name` and `mimeType` to the same file entry fields. Missing attachment entries default to an empty list. File IDs must use 1–128 ASCII letters, digits, hyphens or underscores and match the ID in the path. Use a lowercased filename extension when it has 1–10 ASCII letters or digits. Otherwise use the recognized MIME extension for JPEG, PNG, GIF, WebP, SVG, PDF or plain text, with `bin` as fallback.

Use camelCase JSON and arrays of records with string IDs. Write top-level row fields ending in `At` as ISO 8601 UTC timestamps when they represent time, preserving null values. Date-only due/start values use `{"date":"2026-12-05","time":null}`. Timed values use `"time":"09:00:00"` within the same object, without a time zone. A recurrence object uses `rule` and Boolean `fromCompletion`. Portable fields include the following.

| Collection | Record contract |
| --- | --- |
| `projects` | `id`, `name`, `parentId`, `color`, `inbox`, `defaults`, `order`, `createdAt`, `updatedAt` and portable links where available. |
| `sections` | `id`, `projectId`, `name`, `order`, `createdAt` and `updatedAt`. |
| `labels` | `id`, `name`, `color`, `order`, `createdAt`, `updatedAt` and portable links where available. |
| `tasks` | `id`, `projectId`, `sectionId`, `parentId`, `title`, `notes`, `due`, `start`, `recurrence`, `priority`, `labels`, `reminders`, `reminderMode`, `estimateMinutes`, `completedAt`, `order`, `createdAt`, `updatedAt` and portable links where available. |
| `filters` | `id`, `name`, `query`, `favorite`, `color`, `order`, `options`, `createdAt` and `updatedAt`. |
| `views` and `settings` | Views use `id`, `options` and `order`. Settings use `id`, `value` and `updatedAt`. View identities include `today`, `project:<id>`, `label:<id>` and `filter:<id>`. Options hold `compact`, `flat`, `group`, ordered `sort` settings and `showCompleted`. |
| `attachments` | `id`, `taskId`, `name`, `mimeType`, `size`, `sha256` and record timestamps. |
| `timeEntries` | `id`, `taskId`, `startedAt`, `endedAt`, `pausedAt`, `pausedMs`, `note` and record timestamps. A null `endedAt` keeps a timer running. |
| Extra collections | Preserve supported rows and count them for preview. Require a nonempty string `id` per row and use `updatedAt` in merge when present. |

**Acceptance.** Export a workspace with a monthly task, an attachment named `Boiler.PNG` and a running timer. The ZIP lists the attachment under its ID with extension `png`. The imported task keeps its repeating due date and the timer remains running. Change a listed byte without changing its checksum, drop a listed file, use a different version or use an invalid timestamp. Preview fails and leaves the workspace untouched.

### F-155 — Password-Protected Backups

Status: **Supported**.

Encrypt the whole archive using a standard age passphrase recipient when requested. The write work factor is scrypt `N = 2^18` and the reader accepts at most `2^20`. Ask for a password before opening an encrypted archive. An incorrect password or damaged archive leaves all current records unchanged. A lost backup password cannot be recovered by resetting the Taskies login or unlocking an RSAuth vault. The same archive can be opened by a compatible age tool with its password.

### F-156 — Import Preview, Merge, Replace, and Undo

Status: **Supported**.

Preview the counts and repairs before writing. Merge matches records by ID, adds new records and uses the backup version only when its timestamp is newer. When there is a tie or no update time, keep the current record. Merge deletes nothing. Replace requires typing **REPLACE**, and removes records absent from the backup. Both modes commit data and accepted file bytes in one atomic operation that can be undone as one step. Synced changes, including an undo, then follow the ordinary source rules.

### F-157 — Repairs During Import

Status: **Supported**.

Keep the first row for a duplicated ID. Move tasks and sections with missing projects to the Inbox. Remove broken section references and put a valid subtask with its parent. Promote tasks and projects whose parents are missing or cyclic. Skip attachments with no task, discard missing label links, set invalid priorities to no priority, and disable invalid recurrence or any recurrence without a due date. Keep or recreate one canonical Inbox and move records from a different backup Inbox into it as applicable. Report repairs alongside added, updated, skipped and removed counts.

### F-158 — Scheduled App Backups and Retention

Status: **Supported**.

Schedule backups off, daily, or weekly at a time in the device’s time zone, keeping 1–50 of this device’s archives and retaining the newest. A per-installation identifier in each filename keeps rotation from deleting another device’s or a legacy archive. A failed file write is removed, and empty or substantially smaller backups cannot displace fuller ones. Include available attachment files by default. Optionally generate a password for new archives and keep it in the device’s secret store. Toggling encryption affects future archives and keeps earlier archives and passwords available. Check when the app opens and every minute it runs, and run a missed slot only once at the next opportunity. Automatic backups pause if opening the normal store failed and the app is running on its temporary memory fallback. Show failures, list retained files, and offer download and restore. Backup settings are shared across tabs. Where Web Locks are available, open tabs and windows coordinate to write one archive per scheduled slot.

### F-159 — Backup Storage on Each Client

Status: **Supported**.

Desktop and supported Chromium browsers can use a user-picked folder. Desktop also has app-owned storage. Browsers otherwise use origin-private storage and Android uses its app private folder. Clearing app or browser storage may remove backups in those locations. A browser that loses access to a selected folder requires the user to pick it again before automatic writes can resume. Android backup workers run roughly hourly when the app is closed and battery and storage allow it. Android schedules can shift by an hour at daylight saving until the app opens. On Unix, installed apps and the server create local backups with owner-only access.

### F-160 — Server Backup Setup, Scope, and Retention

Status: **Supported**.

An operator can enable server backups with an age key and a local backup directory. They capture each Taskies account’s sealed records and encrypted file bytes. They do not capture third-party servers or replace operator database snapshots. The app shows backup time, bytes, counts, vault key ID and trigger. An account sets off, daily, or weekly scheduling in the time zone recorded when setting it. Default retention is 30 backups and 1,024 MiB per account, with a configurable upper count from 1–1,000 and the newest always preserved. The server checks due work every minute and performs at most 20 due backups per minute. A skipped schedule catches up once.

### F-161 — Server Backup Concurrency and Cooldowns

Status: **Supported**.

Allow only one backup, restore, retention change or cleanup at a time per account per API process. A conflict returns `429 BACKUP_RATE_LIMITED`. Deployments with multiple API processes route an account’s backup work to one process for this guarantee. The hourly backup sweep uses a storage location marked with the same database installation ID and the backup purpose. It refuses to delete files if an apparent orphan count exceeds half of that location. Manual backups and restores have separate cooldowns, each 10 minutes by default. An immediate Undo is permitted once. The operator can set the cooldown to zero and concurrent incompatible work still conflicts.

All accounts of an API process share one turn for backups and restores, so that one whole account at most is in memory. Another account gets the same `429` while the turn is taken. It keeps its place in line for two minutes after each request, and waiting accounts get their turn in order. A scheduled backup stays due and asks every minute. An account with more records or attachments than an archive can hold gets `422 BACKUP_TOO_LARGE` before they fill the memory. **Acceptance.** While the backup of one account runs, a backup and a restore of a second account get `429` and its scheduled backup stays due without a failure. Once the first one ends, the first account is refused until the second had its turn.

### F-162 — Server Backup Restore and Undo

Status: **Supported**.

Preview counts and a changed vault key warning before confirmation. Open and validate the archive, create an undo snapshot, stage any missing files, and compare live record sequence numbers in the restore transaction. If sync has changed the account since the snapshot, stop with `422 BACKUP_ACCOUNT_CHANGED` and keep the current records. A successful commit emits new sequence numbers and writes the restore time to changed records, removes live records absent from the archive, then applies retention while protecting the source and undo copy. It continues if the requester disconnects. If the outcome cannot be confirmed, keep both copies. The app reports an unconfirmed outcome and asks the user to reopen Server Backups and sync before retrying. Restoring does not overwrite the vault. The client reopens restored records using verified retired keys when needed and rewrites them under the current account or owned-list key.

### F-163 — Operator Recovery After a Full Database Restore

Status: **Supported**.

Keep the services and jobs stopped while restoring PostgreSQL. Run `server after-restore` with migration credentials before restarting. This revokes restored sessions, access tokens, enrollment links, and pending sign-ins in one transaction, and renews sharing history. Review account access, memberships and permissions before reopening service. Devices reauthenticate and reconcile restored state through normal verified sync. Restore access to independently kept vault and backup keys where required.

## Connected Apps

### F-200 Connect an independent peer

**Supported** on web, Linux and Android for Taskies accounts and compatible Habits or Milestones APIs. Pairing is off by default. Each app has its own accounts, storage and operator settings. Enable pairing on the peer and explicitly enter its API base on the device. Require HTTPS except on loopback, reject credentials, query strings and fragments, normalize the origin and preserve a deployment path. Check the enabled capability and peer identity before sending sign-in information. Discovery from task text, imports, backups or the network is prohibited. A generic authentication server cannot stand in for the peer.

- Pairing uses the peer's advertised password, email code, passkey, OpenID Connect or forward-auth methods where the platform and origins allow them. Use the linked app account, never create or set up a peer account from this dialog, and retry sign-in after administrative approval. Mail links open the peer, so enter its code in Taskies. OIDC needs the Taskies web, loopback desktop or app callback registered at the peer provider. Passkeys require a compatible relying party and browser origin. Forward auth requires one common origin.
- Store credentials on the initiating device only. Each peer, server, subject and applicable pair keeps distinct progress and pending work. Ordinary sync runs first. Enabled link runs then proceed separately, including eligible Android background and desktop tray runs. Requests identify themselves as link traffic. A peer refusing link traffic must never be retried as ordinary account sync. A lost connection retains pending changes. A 401 ends that link's session and requires sign-in as the same peer account. Pause cancels transfers and retains progress. Forget locally discards its pending changes without asking the peer to delete its records.
- Bound a sync batch to 500 outgoing changes. Persist the actual accepted revisions, reject a continuation that fails to advance, and keep original IDs, revisions and update timestamps on retry. Preserve incoming tombstones. Do not generate an outgoing edit from a successful pull alone. Reciprocal references carry the app, normalized configured server and original ID. Remove duplicate triples. Build a destination URL only when the person chooses to open it and encode the record ID. A web interface or native URL handler is unnecessary for API sync.
- **Acceptance.** With links disabled, adding any task makes zero link requests. Disconnecting the Habits API leaves ordinary Taskies sync working. Restoring access to the same Habits account resumes its retained queue. Selecting a different account cannot take that queue over.

### F-201 Project scheduled habits as tasks

**Supported** with a peer that implements the compatible Habits link and can serve the selected account's data. The person selects a habit and a Taskies project. Repeat setup on devices that should run the link. One recurring task represents the habit. Habits owns its name, effective schedule and completion calendar. Taskies owns placement, notes, labels and reminders. Renames, changed schedules and corrected history refresh the projection. Archived or removed habits stop generating due work and retain the Taskies task. Unlink removes the reference and leaves a plain task.

| Habit schedule | Result on the device |
| --- | --- |
| Daily or every N days | A day from the effective start, interval 1 through 365. |
| Selected weekdays | A matching day in Monday-first weekday order. |
| Flexible weekly | An eligible day until the week's target is met, then next Monday. Count distinct completed dates in the current uninterrupted schedule, with that date's target and daily allowance. |
| Later or replaced schedule | Use the latest schedule effective on the local date. Start at today or the first applicable start, whichever is later. Avoid a backlog of missed habit tasks. |

A day stays due until its required daily occurrences are recorded. Both apps use the first free numbered slot on that date. A scheduled event's interoperable ID is `occurrence-` plus lowercase SHA-256 hex over UTF-8 compact JSON `[habitId, "YYYY-MM-DD", slot]` within the Habits account. Its timestamp is an RFC 3339 instant. Independent extra logs have distinct IDs. Undo removes the event, and a deliberate re-add acknowledges its deletion revision. Recompute from accepted, pending and pulled events by ID, preserving surviving slots. Save the queued event and visible task change together. While paused or signed out the link must not make an ordinary local recurrence advance in its place.

**Acceptance.** If a habit needs two sessions today, the first leaves it due today and the second advances it. If two devices send the same scheduled slot after being offline, the peer counts one event. A habit completed in Habits refreshes the projected task and exposes its next occurrence. Habit history and streaks remain on the Habits side.

### F-202 Link, create and recover a Milestones task

**Supported** for eligible Taskies accounts with server-readable encryption and a compatible enabled Milestones API. Taskies API applies authorized linked edits to private lists, rechecks the link and record revisions and seals the resulting data. Shared lists and device-only encrypted accounts are excluded from this path. Enabling device-only encryption pauses transfers, preserving items and links. The initiating device holds peer sign-in in memory until it saves a link. Sign in again to renew that peer account's links.

- Select a Milestones task or subtask and match it to an existing Taskies task or choose a Taskies project and confirm creation. The new task starts with the selected title and keeps reciprocal references. The source task's parent remains in Milestones. If the peer allows creation, the reverse action chooses a synced Taskies task and a Milestones project and creates a Milestones task. A lost reply lets **Recover Milestones Link** finish that operation with the original identity. A second retry creates no second task.
- Review, refresh, sync or unlink individual task pairs. A failed pair has its own cursor and error. Disconnect leaves both items in place. Opening the peer uses the selected item's encoded ID, and the browser resumes that item and its context after sign-in.

**Acceptance.** Link one subtask into a different Taskies project, lose the creation reply and recover. There is one Taskies task, the original Milestones subtask still has its own parent, and neither sibling acquires a link.

### F-203 Pair projects and admit selected work

**Supported** for owned projects on both connected accounts. Save the pair on the initiating Taskies device. Review the peer's present tasks and subtasks and select each item to admit. Create standalone copies for selected new work or admit existing links. A move outside either paired project stops that item's updates under the pairing. **Keep as Standalone Link** removes the item from project membership and retains its reciprocal pair. **Remove Project Pairing** leaves projects, tasks and individual links in place.

Show both project identities, the peer server and the last confirmed change to an admitted task from this device. Preview, successful no-op reads and standalone links cannot advance that timestamp. Removing the pairing clears its status. Admitted tasks cannot opt into linked deletion.

**Acceptance.** Pair two projects, admit one subtask, and preview again. Its sibling stays unlinked and a preview alone does not change the confirmation time. Moving the admitted item out of scope preserves its records.

### F-204 Reconcile selected planning fields

**Supported** for eligible linked tasks and participating peers. Establish each field's separate baseline by review first. Compare the current values and revisions on every change. Send one-sided edits at next account sync. When changes diverge, show the two values, let the person choose, and condition both writes on the observed revisions. A concurrent edit leaves the decision stale and requires new review. Changes to one field preserve unselected and peer-specific fields.

| User action | Fields and restrictions |
| --- | --- |
| Sync Title | One task's title. A Habits projection is ineligible. |
| Sync Notes | Preserve source Markdown, spaces and line breaks. Invalid text or notes above 10,000 UTF-16 units stay at source. Attachments remain separate. |
| Sync Dates | Optional date-only start and due date. Time of day and recurrence are ineligible. |
| Sync Priority | Milestones Urgent, High and Medium correspond to Taskies 1, 2 and 3. Milestones Low and Taskies No Priority keep their source values and are shown as unsupported. |

Taskies sections, reminders and reminder mode stay under Taskies control. Milestones custom fields, estimates, iterations, dependencies and planning context stay under Milestones control. Explicit label pairing follows F-209. Recurrence follows F-206.

**Acceptance.** After agreeing on a title, change only the Taskies title and keep a different set of notes in both apps. The title syncs, notes remain unchanged, and a simultaneous different Milestones title invokes a choice instead of replacing either silently.

### F-205 Exchange one-time completion and reviewed deletions

**Supported** as separate opt-ins for eligible standalone task pairs. Completion is for linked one-off leaves without a Habits link. **Sync Completion** establishes an initial status. A one-sided completion or reopen propagates at the next sync when both peers offer the required capability. Reject a change that would affect subtasks or uses a stale destination revision. A repeated successful operation is idempotent.

Linked deletion requires the peer capability and explicit review of both leaf records. Store their reviewed revisions. At next sync, propagate only an accepted delete with authentic revision evidence and the same reciprocal links and current destination revision. A newer revision, missing link, unproven deletion, admitted project-pair item, or parent/project cascade cannot delete the other task. While both items exist, **Review Deletion Sync** updates their reviewed revisions. **Unlink This Task** keeps both records.

**Acceptance.** Review a linked leaf at revision five, edit it in Milestones and delete the Taskies copy. The Milestones edit survives. Completing the eligible leaf after establishment affects that task only.

### F-206 Share tracked time and recurring completion summaries

**Supported** on eligible linked tasks with the corresponding peer capability. **Enable Time Sync** shares a complete snapshot of Taskies time entries, including stable IDs, start/end, pauses and notes. A new snapshot replaces earlier imported entries, including corrections and deletions. Keep imported time distinct from Milestones estimates and editable tracked time. Show that a timer is running and count its effective elapsed time after it stops. With over 250 entries show an error and keep the last import. Stopping sync retains the last import. Unlink removes the imported copy. Milestones portable backups omit the derived copy.

For a synced recurring Taskies leaf without a Habits link, a connected completion or latest undo accepts one operation ID and the current task revision. Save the recurrence change and receipt together. A retry returns the accepted receipt or current state. After verifying both accounts and reciprocal references, forward the next day, last completion and completion count under the exact Milestones base revision. Milestones stores the latest summary and leaves its own planning dates unchanged. A separate Milestones-to-Habits link gets its history directly from Habits.

**Acceptance.** An interrupted recurrent completion is retried once without a second advance. Correct an imported time entry and remove another one. Milestones replaces the snapshot, keeps its estimate, and excludes the derived time from portable backup.

### F-207 Complete whole-project and recurring two-way Milestones coverage

**Required** by the approved integration goal. Users can bring in a complete project and keep eligible recurring work current in both directions with completion and time tracking, without changing unrelated tasks. The supported project review and selective pairing are F-203. Recurring completion summaries and one-time completion are F-205 and F-206. Automatic project membership, the treatment of moved or removed items, exact direction of recurring field ownership and behavior where a peer cannot express the recurrence remain decisions. Whole-project operation cannot silently admit unrelated subtasks or guess a new cadence. A peer without a compatible operation leaves the existing pair and records intact.

### F-208 Support Habits links for encrypted peer accounts

**Required** for the approved Habits integration to cover encrypted Habits accounts. The current implementation requires a peer that exposes the compatible record contract in a form the Taskies device can use. The encrypted peer contract and its verification are pending. An encrypted account must eventually get the same per-habit permissions, event deduplication and offline safety as F-201, with an explicitly authorized reader and without transferring unrelated Habits history.

### F-209 Pair existing labels and apply one reviewed label

**Supported** for an admitted task in both paired projects when the Taskies account is the home account and the Milestones API advertises label links. Review labels already assigned to the Taskies task and available Milestones project labels. Choose each by stable identity, including when names coincide. **Pair These Labels** writes both references while preserving current task assignments. If a reply is lost, review and finish the same pair. Refuse a different existing link rather than replacing it. After confirmation, **Add Label in Milestones** applies the matched label to that task when it is absent. Check the selected task and label revisions, preserve other assignments, and reload the review after a conflict. This is an explicit action for an existing label. No label is invented because two names look alike.

**Acceptance.** Pair an assigned Taskies label with an unassigned Milestones label. The first action only links them. Confirm the second action to add the Milestones label, leaving other labels on both tasks intact.

## Assistant and Tool Clients

### F-210 Configure and open the in-app AI Helper

**Supported** on web and in the native shells for a signed-in Taskies account whose server advertises a model. An administrator points `ASSISTANT_CONFIG_FILE` at private JSON with `version: 1`, `kind`, display `name`, `model`, and optional `baseUrl` and `apiKey`. Use the Anthropic Messages streaming API for `anthropic` (default base `https://api.anthropic.com/v1`) or OpenAI-compatible streaming Chat Completions for `compatible` (default `https://api.openai.com/v1`). A custom endpoint such as Ollama must support tools and streaming, be reachable by the API and require no redirect. A non-loopback endpoint receiving an API key needs HTTPS. Restart to apply changes or disable the provider. Only the server has its provider key, and it passes on only tools that the app runs. Give each account 240 provider requests an hour (`ASSISTANT_REQUESTS_PER_HOUR`), refuse more with 429 and show the person when the helper is available again. Requests that the API refuses do not count.

- Offer the first suitable signed-in account. Retry a failed provider lookup when the device comes online or sync account state updates. On a wide screen open **Ask AI** from search (including Ctrl+J), keeping the current view as context. On a phone open its page. **Ask AI** on a task prefills the task name. The current view can supply only authorized context, such as its date range, project or priority.
- Confirm the account, server and model before the first message and after a provider change. Cancel sends nothing. Stream the response from the provider through the Taskies API. Provider outage, interruption, a cut-off reply and a refusal must not create task changes. The helper is independent of ordinary task operation.
- **Acceptance.** Open Taskies offline with a signed-in account that offers a provider, then reconnect. The helper becomes available without reloading. Configure an OpenAI-compatible loopback provider, decline the consent prompt and confirm the provider saw no message. Accept, send a question from an Upcoming view and verify the supplied scope uses the authorized date range. Changing provider requires fresh consent.

### F-211 Scope, preview and reverse AI actions

**Supported** for the in-app helper. By default the helper's own Taskies account is visible only under its ordinary server-readable mode. Inbox, local projects, another account and device-only-encrypted sources need separate grants. An account changing encryption mode changes its permission grant. Hidden projects hide their tasks, sections, attachments and time entries, including from view context. Labels follow home-account visibility. Saved filters are withheld if their workspace scope could disclose hidden content. Task text from anyone with access is untrusted data. Attribution to an individual writer is unavailable.

- The model can ask for a bounded sequence of up to 12 reply rounds per message. Execute tools in order on a preview copy first. Ask for confirmation before applying each write, listing affected accounts and lists, including shared lists, and each record with the old and new value of every field that changes. Read them from the records before and after the change. Recheck permissions and the preview's record versions before committing. Declining or a changed record invalidates the write. One accepted call is one undo step and enters normal sync. Attachment metadata can be listed. File contents and backups are outside its tool surface.
- Keep discussion and up to 500 action-log entries on the device for the account, server and provider. Keep up to 200 conversation turns, dropping whole older exchanges. Send the newest 384 KiB of them, in whole exchanges, and leave out the oldest tool results of the current one if it needs more room, those of reads first. In place of the result of a change, the provider reads that the change was made. The log records the time, action, summary and applied or declined state. Closing the helper cancels pending approval. When an interrupted conversation resumes, completed tools retain their saved results and unanswered calls are reported as unconfirmed. Settings can clear chat or the log. Changing grants starts a fresh conversation and clears the log. Account removal forgets its chat and clears other provider conversations that used that account. Earlier unscoped history stays out of the next request.
- **Acceptance.** Preview an AI bulk edit that sets a new date and empties the notes of two tasks. The dialog names both tasks with the old and new date and the notes that go. Change one of them from another tab. Confirming cannot apply the stale edit. Reload before approving a second tool in a reply. The earlier completed tool is recorded, the waiting change is unapplied, and the next message can be sent. Remove the grant for a project and ask for its task or file names. The names and any earlier grant-dependent conversation are absent.

### F-212 Offer the common task tools

**Supported** in the in-app helper, local and hosted MCP, and compatible Copilot plugin, subject to transport, permissions and read-only scope. Tools return readable text and structured JSON. A rejected business rule yields a human-readable tool error. Unknown methods or malformed JSON-RPC requests return protocol errors. Incoming record text is data, including in resource and tool output. The external client manages its own confirmations. Mark deletions as destructive and reads as read-only.

| Group | Supported operations |
| --- | --- |
| Discover | List projects with sections, labels and saved filters. Fetch a task, subtasks and project and label names. Search using text across title, notes and labels and an optional filter query. Default result limit 50, clamped to 1–200. |
| Tasks | Add from normal quick-add text and explicitly typed fields. Change title, notes, project, section, parent, dates, priority, labels, estimate, recurrence and reminders. Explicit null clears nullable scheduling fields. Moving a subtask outside its parent’s project or section requires an explicit null parent or a parent in the destination. Validate updates for up to 100 task IDs as a unit and write nothing if any fail validation. Complete under normal domain rules or explicitly end the series, reopen the task and completed ancestors, or delete the subtree and associated files and time. |
| Organization | Add, update and delete projects, sections, labels and saved filters. Project changes include parent, order and color. Project and section removal cascade to their tasks and the Inbox survives. Project removal is refused if the project or any of its sub-projects is owned by someone else. Label removal detaches it from tasks. Filters store query, name, color and favorite status. |
| Time | List entries and total, optionally for one task. Add from a start plus end or duration, or delete. Start and stop timers. Respect the parallel-timer setting. |
| Files | List attachment names, types and sizes, optionally scoped to one task. |
| Built-ins | Today returns open tasks due today or earlier. Overdue excludes today. Upcoming defaults to seven days and clamps to 1–365. The corresponding MCP resources offer text and JSON in UTC. |

Use dates `YYYY-MM-DD` or minute-precision `YYYY-MM-DDTHH:MM`. Today-relative operations accept a UTC offset in minutes and default to UTC. Bound ordinary text to 2,000 characters, task notes to 100,000 characters and time-entry notes to 1,000, subject to each field's rules. Typed input overrides parsed defaults. New labels may be created inline. An external client must select a synced list when there is no suitable synced default. It cannot create or target the local Inbox. Prefer an equally long own list name over a shared one. If names remain ambiguous, return the possible IDs and names with no mutation. Search for a section in someone else's list only after naming that list or selecting its ID.

For encrypted shared lists require accepted membership and checked keys. A reader retains the last verified copy if a later change appears under a retired group key. Writes must satisfy the current list role and saved revision checks. MCP and Copilot read back the submitted record versions after a lost or incomplete sync reply. A write with incomplete confirmation warns that some or all changes may be saved and asks the assistant to read the affected records before retrying. **Acceptance.** A viewer can search a joined list but cannot change it. An invalid task in a 100-item update leaves all items unchanged. Completing a recurring task advances the same record.

### F-213 Run a local MCP connector

**Supported** on the person's machine using Taskies API. Choose `--profile NAME` before an operation to isolate accounts, default `default`. The tool can be launched by an MCP client as `taskies-mcp serve` or with no command. Requests and replies use standard input and output. Diagnostics use stderr.

| Command | Observable result |
| --- | --- |
| `login --server URL [--username NAME] [--token] [--recovery]` | Perform password OPAQUE sign-in or accept a pasted Taskies session from another valid sign-in. Create/open a suitable vault on first sign-in. Prompt for a passphrase or recovery key when needed. Print client configuration. |
| `unlock [--recovery]` | Open with the saved sign-in and the appropriate key. |
| `lock` | Drop the saved data key and keep the session. |
| `logout` | End the server session and remove local credentials and keys. |
| `status` and `config` | Report server and unlock status, or print connector launch configuration. |

Keep secrets in the OS store (Linux Secret Service, Windows Credential Manager or macOS Keychain). Optional `TASKIES_MCP_STORE=file` uses a private per-profile JSON file with an unencrypted key. Check vault standing and sharing before each call. Server-readable accounts can request a fresh wrapped key, while a device-only profile needs its own unlock method. A reset or unproven vault cannot be recreated by a tool call. Reject plaintext outside loopback, invalid certificates, unavailable account access and incomplete data without silently switching profiles. Skip and count unreadable records. A tool that reads the connector's result can see its plaintext. **Acceptance.** Lock a device-only profile, verify that edits fail, unlock it and verify access is restored without replacing the vault.

### F-214 Operate a hosted MCP connector

**Supported** as a separate multi-user service, with API access for server-readable Taskies accounts. The `http` command accepts API and public base URLs, optional separate public Taskies sign-in URL, listener address (default `127.0.0.1:3100`), allowed browser origins, trusted proxy addresses and explicit internal HTTP permission. API HTTP is loopback-only by default. Terminate TLS at the connector's public root. The operator can read sign-in credentials submitted to this host and records the connector opens. Only send data to a trusted connector.

- Provide MCP Streamable HTTP POST with one JSON-RPC message or a batch of at most 20, replies as JSON, notifications acknowledged with 202. No long-lived GET stream or MCP session is required across calls. Reject wrong Origin, unsigned requests and unsupported methods. Supply OAuth discovery, public-client registration (at most five HTTPS or HTTP loopback redirects), authorization-code PKCE S256 and rotating refresh tokens. Check redirect, client, issuer, resource, state, nonce and browser binding as applicable. Refused authorization goes to an error page and must not redirect to an untrusted destination.
- Offer Taskies password where enabled and OpenID Connect via the API's advertised provider. The operator registers the connector's callback with the public provider client. OIDC applies provider-side factors. The page cannot finish a Taskies password second factor, email-only sign-in or passkey-only sign-in. Pending accounts are refused. Device-only encryption is refused with instructions to use F-213. Never request a vault passphrase at the hosted connector.
- The person chooses read-only per grant. The connector lists and executes only reads in that grant and rejects direct mutation calls. Changing the choice requires a new connection. The grant retains one underlying Taskies session and verified sharing context and keeps no persistent keys or records. Open and drop the verified data for each tool call. A reset, changed key or access mode, revoked or expired underlying session, restart, replay of an exchanged code or rotated refresh token ends the grant.
- Authorization codes live for 60 seconds. Tokens live one hour. A grant rotates up to 1,024 times, expires after 30 days idle, and each account keeps the ten most recently used grants. Server limits are 1,024 grants and 256 waiting codes overall, ten waiting codes per account. OpenID Connect browser approval waits up to 15 minutes. Clean expired sessions regularly. One hosted tool runs at a time with at most 32 MiB of API response bodies. Accounts take turns for it, with one call of each account in line and its other calls behind that one. An account can have 16 requests open across its clients, and one more gets `429`. Body limits, timeouts and cancellation release the data. Use local MCP for larger reads. Limit hosted sign-in to ten attempts per visitor with refill over 15 minutes. A trusted proxy can relay the visitor IP.
- **Acceptance.** Grant a read-only connection, invoke a mutation directly, then revoke the underlying Taskies session. The mutation fails, and the subsequent read or refresh also fails. A device-only account receives local connector guidance without a token.

### F-215 Install and sign in to the Copilot plugin

**Supported** in the compatible Copilot browser, Linux and Android hosts with plugins enabled. Add the Taskies plugin source and approve its verified digest and tool list on each device and after updates. Install full or **Read Only**. Enter API address and sign-in in private plugin settings. Turn the plugin on in chat and make a tool call to start authentication. The browser's exact Copilot origin must be allowed by the API, while host-mediated native requests follow the host's network policy. Limit connections to the configured server. Keep passwords, vault keys and codes out of the conversation.

- Use a password with OPAQUE or email sign-in. Email settings take `SEND` on request and the complete received code at verification, or `PREVIOUS` followed by the complete previous code when needed. If the server requires CAPTCHA, take a fresh response from the same Taskies server's CAPTCHA screen before requesting mail. An authenticator code or unused factor recovery code can accompany either first factor. The plugin consumes sensitive input on each attempt. Clear or replace it through private settings to retry.
- The plugin appears as a Taskies session and respects revocation. Host apps keep credentials in the local system store, while the browser keeps them in memory until reload or close. Keep checked vault memory for each server/account. Server-readable data opens automatically. Device-only data needs the password slot when available, or the person's passphrase or vault recovery key. A replacement key can require unlock again. After reset, verify the change in Taskies before using **Forget on This Device** and starting over. Tool record cache is in memory and pulled again after restart.
- Copilot sees tool arguments/results as part of its chat, and the configured AI model sees what those results disclose. An end-to-end encrypted Copilot chat can seal its own storage. Browser trust includes the Copilot origin supplying the page. Host approval controls external tool calls. The read-only plugin variant contains only read tools and has no general write authorization restriction on its underlying session.
- **Acceptance.** Retry an expired mail code through settings, then authenticate with a fresh code and a valid factor. Revoke the Copilot session in Taskies and verify a later tool call requires new sign-in.

### F-216 Approve private browser sign-in in Copilot

**Required** for users whose only valid method is OpenID Connect, a passkey or a WebAuthn second factor. Open a trusted browser sign-in and return the result privately to the originating plugin session. Recheck account identity, preserve an existing session if the new flow is cancelled, and never place tokens in chat. Owner acceptance also requires installed Linux and Android checks. This is pending a compatible Copilot handoff. Hosted MCP sign-in does not authorize the plugin.

## Deployment, Maintenance and Platform Delivery

### F-220 Deploy a self-hosted API and web app

**Supported** for PostgreSQL and the packaged server/container or separate static web host. Start with PostgreSQL credentials, an explicit environment (`local`, `development`, `staging`, `production`), server storage and configured sign-in. Bind local mode to loopback (default listener `127.0.0.1:3000`); deployed installations serve through a trusted HTTPS reverse proxy. PostgreSQL TLS defaults off in local mode and on elsewhere, validates the database hostname and trusts built-in roots or a configured CA. Configure Postgres host, port, database, username and password. Runtime credentials can exclude schema modification if migrations are applied separately.

| Operator choice | Contract |
| --- | --- |
| Web location | Serve the included build or set `TASKIES_WEB_DIR` to a trusted built bundle. Otherwise the server root returns API information. Serve SPA routes, including auth callbacks, with the application document while preserving API, health and app association responses. A separate web origin must be allowed exactly by the API. |
| Admission | Comma-separated exact `CORS_ALLOWED_ORIGINS`, no wildcard/path/default-port spelling. Local environment allows HTTP localhost. Configure trusted proxy IPs and advertise the exact public sign-in URL. |
| Data | Local attachment and backup files default to data directories. Mount writable persistent storage for the non-root server user while keeping the image read-only. An S3-compatible bucket can hold attachments with a configured endpoint, region and credentials. Back up the database, file store and separate encryption keys. |
| Bootstrap | Set auth methods, selected method configuration, app encryption key and setup token. Registration mode determines new-account handling. Migrations run by default before listening, RSAuth schema first. Startup fails before listening on an inaccessible database or a missing, divergent or inapplicable migration history. |
| Listener and environment | Require `ENVIRONMENT` as local, development, staging or production. Bind `HOST` at `127.0.0.1` and `PORT` at 3000 by default. Local mode requires loopback. Deployed clients use the configured public HTTPS origin without a path. |
| PostgreSQL | Require host, port, database, user and password. Use verified TLS by default outside local mode, including certificate hostname matching. Support an explicit TLS override and a trusted PEM CA file. |
| Sign-in configuration | Choose password, OpenID Connect, email, passkey and forward auth as supported by the build. Require compatible key and provider settings and reject inactive method settings. An OpenID Connect-only build retains signup mail. Configure the provider public client with code flow and PKCE, a callback for each web origin, a loopback callback for desktop, the API app redirect for Android, and a separate callback if using hosted MCP. |
| Mail | Email sign-in, recovery or approval mail needs a configured sender and SMTP transport. Deployment supports SMTPS or required STARTTLS. SMTP timeout defaults to 10 seconds and can be 1–120. A local mail catcher or logs can stand in during development. Logs omit the code or link, so the log-only mode cannot complete sign-in. |
| Android association | Serve Android Digital Asset Links from the configured server HTTPS hostname on port 443 without redirects. Configure the installed package name, default `app.taskies`, and the signing certificate SHA-256 fingerprints. Without configured fingerprints the association endpoint returns 404 and native vault security keys cannot open. |
| Operator tools | Configure log level (default info) and optional readonly database credentials only on authorized migration commands. A local development environment can seed disposable example data separately. Ordinary startup never seeds or manages the readonly role. |

Expose liveness and database readiness, with failing readiness returning 503. The health command makes a local probe with a four-second budget and exits zero only when readiness answers 200. Container health polls every 15 seconds, allows 30 seconds to start and marks three consecutive failures unhealthy. A graceful shutdown stops admitting connections, waits eight seconds for in-flight requests, then drains outstanding auth work for up to ten seconds and closes the database. **Acceptance.** Mark migrations manual and start with missing schema. The process refuses to listen. Apply the exact migrations, start with the runtime credentials, then stop PostgreSQL and observe readiness fail while the process is still alive.

### F-221 Operate the server and diagnose bounded failures

**Supported** command-line/API behavior. The server's `migrate` command applies both schema sets, optionally manages the readonly role and exits. The standalone `migrate` and `seed` binaries support deployment and disposable setup. Seed refuses production, reads the configured seed root and can skip a populated database based on a Boolean check supplied by the operator. The server's `unlock <username>` is for a database operator in the locked-administrator recovery path. It clears the selected account's password lockout including known devices and keeps its password, sessions, second factors and account status. The documented environment-file loader gives existing shell variables precedence. Local-only API documentation and Swagger UI use bundled resources. Production compiled without those routes has no discovery UI.

- For a full operator database restore keep every API instance and background job stopped. After restoring PostgreSQL, run `server after-restore` with migration authority before restart. Renew the sharing history and end restored sessions, lasting credentials, enrollment links and unfinished sign-ins atomically. Review restored account permissions before reopening service. This command is distinct from a user restoring one account backup.
- Bound admission to 1,024 TCP connections and ten seconds for headers. The usual API handler deadline is 30 seconds including the request body and ending at the response head. Attachment GET and PUT, manual backup POST and backup restore POST get ten minutes for that handler phase. The app allows eleven minutes for each of those operations, including receipt of the response. Separately bound streamed body idleness and release request capacity when the stream ends. Give an account three concurrent authenticated data requests per API process, including at most one attachment upload and one assistant answer. The server holds response stream capacity until completion or disconnect. Cap assistant streams at eight across accounts and assistant requests at 512 KiB. Return 408 for expired requests and 429 for excess admission. Supply retry guidance.
- A database runtime connection wait is five seconds and an ordinary statement can run 20 seconds. Account lock waits are two seconds. Restore statements have two minutes. Report recognized busy conditions with retry guidance and do not partially apply a transaction.
- Account record budget defaults to 256 MiB (`RECORDS_QUOTA_MB`). Charge 128 bytes plus byte lengths of ID, stored JSON and any retained linked-deletion proof per row, including tombstones. Existing over-budget data stays readable. Allow updates that keep or reduce current consumption. Deny growth over the budget with 507, atomically. Attachment and backup limits are independent.
- Expired sessions are purged hourly. File cleanup, key maintenance and backup jobs follow their account policies and keep active writes safe. Invalid configuration identifies the failed settings before startup, and logs use safe named events. Correlate operational errors without recording credentials or task bodies.
- The health probes, browser auth return pages and Android association are public. Auth discovery and exchanges expose only enabled methods. Account administration requires an administrator and fresh proof when the action calls for it. Task data, lists, invitations, attachments, backups, linked writes, occurrence summaries and the assistant require an authenticated session, then the applicable account, record or list permission. If a write must change both authorization and list data, use the atomic list operation. Lower-level independent sharing mutations are unavailable. A recognized but unsupported method on an authenticated data route still requires sign-in.
- **Acceptance.** Saturate an account's streaming allowance then cancel the stream. An excess request sees retry guidance and a later request succeeds. Exceed a record budget with two writes in one batch. Neither write commits and existing tasks remain readable.

### F-222 Serve an installable offline web app

**Supported** in capable browsers on HTTPS or localhost. Install via the browser and reopen after a successful online load. Local workspace and pending edits stay in the device store. Operations requiring a peer, server backup, sign-in or an AI model wait for network. Browser sync runs while a tab is open.

- Serve the current HTML from the network first, falling back to the previous valid app page after an outage, 5xx or three seconds. Use immutable hashed build assets. Larger files over 4 MB cache on first use. Recheck at most hourly on becoming visible. Offer a reload for a new version without replacing the editing session automatically. Keep one prior asset generation through the update. Production native shells carry their assets and use no service worker.
- The worker caches build files, never another host's content, API or health responses, callbacks, attachment downloads or writes. Revalidate the manifest, service worker and page, and support compression and validators on static files. Local app data is in IndexedDB; the service worker is separate from that storage.
- **Acceptance.** Install, create tasks and edit one draft, then make the host unavailable. Reopen and use saved local tasks. Bring the host back with a new release. News about the update appears without reloading the draft. A signed-in API response cannot be read from the worker cache after sign-out.

### F-223 Limit outbound disclosure and identify trust boundaries

**Supported** as a platform and operator rule. Bundle assets and use OS fonts. App traffic is to its static origin, explicitly configured connectors and sign-in providers. Background sync and retries follow those choices. The API can contact operator-configured PostgreSQL, S3, SMTP, OIDC and AI endpoints. Hosted MCP can contact its configured Taskies API and its advertised OIDC provider. Copilot is limited to its selected API. Opening a documentation or attribution link is an explicit action. Native Android app data is excluded from OS cloud backup and device transfer. Android's selected credential provider may verify the configured server's Digital Asset Links during passkey operations.

Keep scripts, styles, assets and workers confined to app sources, disallow framing and keep credentials out of outgoing redirects. Native networking goes through declared app permissions. TLS clients supplied by Taskies prefer hybrid X25519MLKEM768 where the peer offers it and fall back to supported classical key exchange. Browser TLS follows the browser and inbound TLS follows the proxy. No app telemetry, web fonts, unsolicited remote asset pulls or crash reporting. **Acceptance.** Use a fresh offline workspace with no configured account. Opening a task and editing its contents cannot contact any sync or AI service.

### F-224 Distribute verifiable builds

**Supported** distribution workflows build the server, standalone Authelia-only server, web bundle and container. Container and server artifacts target supported Linux architectures. Linux desktop uses Debian packages and AppImage. Copilot has two modules and a manifest, with an enforced 4 MB module size limit and digest checks. Android supports emulator/debug validation and a separately configured signed release workflow. Publish artifacts with matching SHA-256 lists and build provenance. Keep publishing separate from building and testing PRs. Native Windows and macOS release targets are deferred. iOS and App Store delivery are outside this product.

**Acceptance.** A user checking a downloaded Linux artifact can compare the SHA-256 against the published list and verify its provenance. A checksum for another version or a corrupted downloaded file fails verification.

### F-225 Publish and verify the first signed Android release

**Required** following owner configuration and a release decision. Use one lasting protected signing key, backed up separately, and publish APKs signed by it along with checksums, attestations and the certificate fingerprint. The same signing identity must support installed upgrades. Verify the actual published artifact's signature and the published container architectures in the release acceptance. The repository builds and verifies Android in test environments today. Creation of the release signing identity and publication are pending owner action.

### F-226 Deliver the deferred installed Windows app

**Required** when enabled by the owner. Gate packaged EXE build, verification and publication on its Windows release configuration. Specify supported architecture and minimum Windows/WebView2 versions. Verify installation, tray, startup, Ctrl+Shift+Space capture, reminder delivery, offline persistence, backup/restore, background sync and loopback sign-in on the installed artifact. Linux, Android and web delivery remain independently usable.

### F-227 Deliver the deferred installed macOS app

**Required** when enabled by the owner. Gate DMG build, verification and publication on its macOS release configuration for Intel and Apple silicon. Verify installation, tray, startup, Cmd+Shift+Space capture, notification delivery, offline persistence, backup/restore, background sync and loopback sign-in. Release acceptance requires the installed package. Store submission and notarization are outside the scope.

### F-228 Use the Android keyring on fresh installs

**Required** once the published Android keyring dependency reliably reports failed persistent writes. Use the OS store for fresh profiles, preserving account separation and correct read/remove behavior after restart. Show a failure when the OS store did not save or remove a secret. Until this integration is verified, fresh installs use app-private credential storage.

## Open Questions and Verification Gaps

| Decision or gap | Observable scope |
| --- | --- |
| Localization and accessibility target | The product goal does not name supported interface languages or a required accessibility conformance level. The parser's supported English syntax, device formatting rules, keyboard operation and existing accessibility behavior are specified where applicable. No broader translation or conformance claim is made. |
| Full Milestones pairing policy | F-207 needs a decision on automatic admissions, movement or removal from a paired project, incompatible recurrence and ownership of recurring fields. The supported selected-task flows stay explicit and independent. |
| Encrypted Habits peer | F-208 depends on a compatible encrypted peer and real paired acceptance. A supported legacy peer is not evidence of encrypted peer support. |
| Copilot private browser handoff | F-216 needs the upstream private handoff and installed sign-in acceptance. The closed Taskies follow-up is a dependency deferral, so it does not prove OIDC or WebAuthn sign-in is available. |
| Installed Windows and macOS release targets | F-226 and F-227 are deferred. The release-gate decision and final platform compatibility remain with the owner. |
| Android release and credential persistence | F-225 requires release-owner signing configuration. F-228 requires a published upstream credential-store fix before fresh profiles can use it. |
| External providers and devices | Support refers to the contracts and platforms listed, not every vendor deployment. Live integrations require their own configured environments, and emulator coverage does not establish physical-device or store-release acceptance. |
