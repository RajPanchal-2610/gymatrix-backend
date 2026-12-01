-- Add configurable daily shift hours per staff member (defaults to 8 hours/day)
ALTER TABLE public.gym_staff
ADD COLUMN IF NOT EXISTS daily_shift_hours NUMERIC(4,2) NOT NULL DEFAULT 8.00;
