export * from './common';
export * from './app';
export * from './repo';
export * from './changes';
export * from './log';
export * from './diff';
export * from './branch';
export * from './sync';
export * from './rewrite';
export * from './tools';

import type { AppCommands, AppEvents } from './app';
import type { BranchCommands } from './branch';
import type { ChangesCommands, ChangesEvents } from './changes';
import type { DiffCommands } from './diff';
import type { LogCommands, LogEvents } from './log';
import type { RepoCommands, RepoEvents } from './repo';
import type { RewriteCommands } from './rewrite';
import type { SyncCommands } from './sync';
import type { ToolsCommands, ToolsEvents } from './tools';

export interface Commands
  extends AppCommands,
    RepoCommands,
    ChangesCommands,
    LogCommands,
    DiffCommands,
    BranchCommands,
    SyncCommands,
    RewriteCommands,
    ToolsCommands {}
export type CommandName = keyof Commands;

export interface Events extends AppEvents, RepoEvents, ChangesEvents, LogEvents, ToolsEvents {}
export type EventName = keyof Events;
