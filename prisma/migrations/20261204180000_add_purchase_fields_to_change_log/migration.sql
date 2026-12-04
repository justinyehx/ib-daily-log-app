-- Purchased and Other sale join the tracked fields.
--
-- Purchased drives brides sold and the close rate, so flipping it is the most
-- direct way to move a stylist's numbers. Other sale is tracked alongside it
-- because it feeds commission.

ALTER TYPE "ChangeLogField" ADD VALUE IF NOT EXISTS 'PURCHASED';
ALTER TYPE "ChangeLogField" ADD VALUE IF NOT EXISTS 'OTHER_PURCHASE';
