-- Create table for Trainer / Staff Attendance Regularization & Punch Requests
CREATE TABLE IF NOT EXISTS public.gym_staff_attendance_requests (
    id BIGSERIAL PRIMARY KEY,
    gym_id BIGINT NOT NULL REFERENCES public.gyms(id) ON DELETE CASCADE,
    staff_id BIGINT NOT NULL REFERENCES public.gym_staff(id) ON DELETE CASCADE,
    attendance_id BIGINT REFERENCES public.gym_staff_attendance(id) ON DELETE SET NULL,
    request_type TEXT NOT NULL CHECK (request_type IN ('ADD', 'EDIT', 'DELETE')),
    attendance_date DATE NOT NULL,
    check_in_time TIME WITHOUT TIME ZONE,
    check_out_time TIME WITHOUT TIME ZONE,
    reason TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
    reviewer_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    reviewer_note TEXT,
    reviewed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Indices for rapid querying
CREATE INDEX IF NOT EXISTS idx_staff_att_req_gym_id ON public.gym_staff_attendance_requests(gym_id);
CREATE INDEX IF NOT EXISTS idx_staff_att_req_staff_id ON public.gym_staff_attendance_requests(staff_id);
CREATE INDEX IF NOT EXISTS idx_staff_att_req_status ON public.gym_staff_attendance_requests(status);
