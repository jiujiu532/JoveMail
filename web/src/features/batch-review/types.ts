export type Mode = 'precise' | 'quick';
export type TargetInput = { email: string; expected?: string };
export type Draft = {
  name: string;
  mode: Mode;
  sender?: string;
  subject?: string;
  contains?: string;
  duration_minutes: number;
  targets: TargetInput[];
};

export type Target = {
  id: number;
  revision: number;
  email: string;
  expected?: string;
  status: 'pending' | 'waiting' | 'review' | 'confirmed' | 'missed' | 'incomplete' | 'stopped';
  problem: string;
  round_id?: number;
  original_status?: Target['status'];
  message_available?: boolean;
  corrected?: boolean;
};

export type Round = {
  id: number;
  started_at: string;
  deadline: string;
  status: 'running' | 'checking' | 'completed' | 'stopped';
  total: number;
  confirmed: number;
};

export type Task = Omit<Draft, 'targets'> & {
  id: number;
  status: 'draft' | 'partial' | Round['status'];
  created_at: string;
  first_started_at?: string;
  total: number;
  confirmed: number;
  pending: number;
  targets?: Target[];
  rounds?: Round[];
  keys?: { id: number; name: string }[];
  corrections?: {
    target_id: number;
    reason: string;
    created_at: string;
    action: 'confirm' | 'replace' | 'withdraw';
  }[];
};

export type Candidate = { id: string; subject: string; from_address: string; accepted_at: string };
export type Correction = { target_id: number; revision: number; message_id: string; reason: string };

export type AppBatchTasksSummary = {
  total: number;
  draft: number;
  partial: number;
  running: number;
  checking: number;
  completed: number;
  stopped: number;
};

export type AppBatchTasksPageResponse = {
  items: Task[];
  page: number;
  per_page: number;
  total: number;
  total_pages: number;
  summary?: AppBatchTasksSummary;
};

export type AppBatchTaskItemsSummary = {
  total: number;
  pending: number;
  waiting: number;
  review: number;
  confirmed: number;
  missed: number;
  incomplete: number;
  stopped: number;
  corrected: number;
};

export type AppBatchTaskItemsPageResponse = {
  items: Target[];
  page: number;
  per_page: number;
  total: number;
  total_pages: number;
  summary?: AppBatchTaskItemsSummary;
};
