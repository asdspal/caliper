import { Box, Text } from '@forge/react';
import { getStateBadgeMeta } from './stateBadgeData.ts';

export interface StateBadgeProps {
  state: string;
  testId?: string;
}

export function StateBadge({ state, testId }: StateBadgeProps) {
  const meta = getStateBadgeMeta(state);
  return (
    <Box testId={testId ?? `caliper-state-${state}`}>
      <Text>{`${meta.symbol} ${meta.label} (${state})`}</Text>
    </Box>
  );
}

export default StateBadge;
