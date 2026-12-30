export type FeedbackStatus = 'open' | 'closed';
export type FeedbackAuthorRole = 'user' | 'admin';
export type FeedbackWaiting = 'admin' | 'user' | '';

export type FeedbackMessage = {
  id: number;
  author_id: number;
  author_role: FeedbackAuthorRole;
  body: string;
  created_at: string;
};

export type FeedbackTicket = {
  id: number;
  subject: string;
  status: FeedbackStatus;
  last_message_at?: string | null;
  last_author_role: FeedbackAuthorRole;
  closed_at?: string | null;
  created_at: string;
  messages?: FeedbackMessage[];
};

export type AdminFeedbackTicket = FeedbackTicket & {
  user_id: number;
  user_email: string;
  waiting?: FeedbackWaiting;
  has_admin_reply?: boolean;
};

export type AdminFeedbackSummary = {
  total: number;
  open: number;
  closed: number;
  waiting_admin: number;
  waiting_user: number;
};

export type FeedbackTicketInput = {
  subject: string;
  body: string;
};

export type FeedbackReplyInput = {
  body: string;
};
