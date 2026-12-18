// Mirrors the server's SessionState (server/src/agent/sessionManager.ts).
export type Phase =
  | "idle"
  | "drafting"
  | "awaiting_send_approval"
  | "sending"
  | "sent"
  | "awaiting_action_confirmation";

export interface EmailDraft {
  id: string;
  to: string[];
  cc: string[];
  subject: string;
  body: string;
  status: "draft" | "approved_for_send" | "sent";
  revisionCount: number;
  gmailDraftId?: string;
  recoveryNote?: string;
  awaitingSendApproval?: boolean;
}

export interface PendingAction {
  id: string;
  kind: "delete_task" | "apply_job";
  title: string;
}

export interface JobCriteria {
  keywords: string;
  location: string;
  experienceYears: number | null;
  minSalaryLakhs: number | null;
  postedWithinDays: number | null;
  hideApplied: boolean;
}

export type ApplyType = "direct" | "company_site" | "unknown";

export interface JobListing {
  id: string;
  site: "naukri" | "linkedin" | "adzuna";
  title: string;
  company: string;
  location: string;
  experience: string;
  salary: string;
  url: string;
  applyType: ApplyType;
  postedAt?: string;
  snippet?: string;
  alreadyApplied?: boolean;
  checked?: boolean;
}

export interface JobSearchResult {
  site: "naukri" | "linkedin" | "adzuna";
  criteria: JobCriteria;
  searchedAt: string;
  jobs: JobListing[];
  filteredBySalary: number;
  filteredByExperience?: number;
  filteredByAge?: number;
  filteredApplied?: number;
  signedIn?: boolean;
  checking?: boolean;
  checkError?: string;
  note?: string;
}

export interface JobPrep {
  jobId: string;
  title: string;
  company: string;
  url: string;
  applyType: ApplyType;
  alreadyApplied: boolean;
  checklist: string[];
  createdAt: string;
}

export interface SessionState {
  success: boolean;
  sessionId: string;
  phase: Phase;
  activeDraft: EmailDraft | null;
  pendingAction: PendingAction | null;
  spokenResponse: string;
  naukriOutput: JobSearchResult | null;
  jobPrep?: JobPrep | null;
  jobCriteria: JobCriteria;
  code?: string;
}
