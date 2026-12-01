-- Preserve original punch times before a regularization request is approved
ALTER TABLE public.gym_staff_attendance_requests
ADD COLUMN IF NOT EXISTS previous_check_in_time TIME,
ADD COLUMN IF NOT EXISTS previous_check_out_time TIME;
