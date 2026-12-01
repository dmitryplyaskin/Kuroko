import { constants, getPriority, setPriority } from 'node:os';

const backgroundPriority = constants.priority.PRIORITY_BELOW_NORMAL;
if (getPriority() < backgroundPriority) {
  setPriority(backgroundPriority);
}
