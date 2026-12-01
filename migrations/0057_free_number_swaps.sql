-- When the user traded this free number for a new one (services/numbers.ts swapIncluded). Each swap
-- buys a number from the carrier, so an account swaps once every FREE_NUMBER_SWAP_DAYS.
ALTER TABLE numbers ADD COLUMN swapped_at INTEGER;
