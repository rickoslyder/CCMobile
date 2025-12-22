'use client';

import { useState, useCallback, useEffect } from 'react';
import {
  GitBranch,
  GitCommit,
  Plus,
  Minus,
  FileEdit,
  FileQuestion,
  RefreshCw,
  X,
  ChevronDown,
  ChevronRight,
} from 'lucide-react';
import {
  Drawer,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui/drawer';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import type { GitStatus } from '@claude-code-mobile/shared';

interface GitStatusDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectPath: string | null;
  onGetStatus: (path: string) => Promise<GitStatus>;
  onGetDiff: (path: string, file?: string) => Promise<string>;
}

// File status icons and colors
const statusConfig: Record<string, { icon: React.ReactNode; color: string; label: string }> = {
  added: { icon: <Plus className="h-4 w-4" />, color: 'text-green-500', label: 'Added' },
  modified: { icon: <FileEdit className="h-4 w-4" />, color: 'text-yellow-500', label: 'Modified' },
  deleted: { icon: <Minus className="h-4 w-4" />, color: 'text-red-500', label: 'Deleted' },
  untracked: { icon: <FileQuestion className="h-4 w-4" />, color: 'text-gray-400', label: 'Untracked' },
  renamed: { icon: <FileEdit className="h-4 w-4" />, color: 'text-blue-500', label: 'Renamed' },
};

interface FileStatusItemProps {
  file: string;
  status: string;
  onShowDiff: (file: string) => void;
}

function FileStatusItem({ file, status, onShowDiff }: FileStatusItemProps) {
  const config = statusConfig[status] || statusConfig.modified;

  return (
    <button
      className="flex items-center gap-2 w-full px-3 py-2 hover:bg-accent rounded-md text-left"
      onClick={() => onShowDiff(file)}
    >
      <span className={config.color}>{config.icon}</span>
      <span className="flex-1 truncate text-sm">{file}</span>
      <span className="text-xs text-muted-foreground">{config.label}</span>
    </button>
  );
}

interface FileSectionProps {
  title: string;
  files: Array<{ file: string; status: string }>;
  onShowDiff: (file: string) => void;
  defaultExpanded?: boolean;
}

function FileSection({ title, files, onShowDiff, defaultExpanded = true }: FileSectionProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);

  if (files.length === 0) return null;

  return (
    <div className="mb-4">
      <button
        className="flex items-center gap-2 w-full px-3 py-2 text-sm font-medium text-muted-foreground hover:text-foreground"
        onClick={() => setExpanded(!expanded)}
      >
        {expanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
        {title}
        <span className="ml-auto text-xs bg-muted px-2 py-0.5 rounded-full">
          {files.length}
        </span>
      </button>
      {expanded && (
        <div className="ml-2">
          {files.map(({ file, status }) => (
            <FileStatusItem key={file} file={file} status={status} onShowDiff={onShowDiff} />
          ))}
        </div>
      )}
    </div>
  );
}

export function GitStatusDrawer({
  open,
  onOpenChange,
  projectPath,
  onGetStatus,
  onGetDiff,
}: GitStatusDrawerProps) {
  const [gitStatus, setGitStatus] = useState<GitStatus | null>(null);
  const [diffContent, setDiffContent] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Load git status
  const loadStatus = useCallback(async () => {
    if (!projectPath) return;

    setIsLoading(true);
    setError(null);
    try {
      const status = await onGetStatus(projectPath);
      setGitStatus(status);
    } catch (e) {
      setError('Failed to load git status');
      console.error('Failed to load git status:', e);
    } finally {
      setIsLoading(false);
    }
  }, [projectPath, onGetStatus]);

  // Load status when drawer opens
  useEffect(() => {
    if (open && projectPath) {
      loadStatus();
    }
    if (!open) {
      setDiffContent(null);
      setSelectedFile(null);
    }
  }, [open, projectPath, loadStatus]);

  // Show diff for a file
  const handleShowDiff = useCallback(async (file: string) => {
    if (!projectPath) return;

    // Clear stale diff immediately when switching files
    setDiffContent(null);
    setSelectedFile(file);
    setIsLoading(true);
    try {
      const diff = await onGetDiff(projectPath, file);
      setDiffContent(diff);
    } catch (e) {
      setError('Failed to load diff');
      console.error('Failed to load diff:', e);
    } finally {
      setIsLoading(false);
    }
  }, [projectPath, onGetDiff]);

  // Go back to status view
  const handleBack = useCallback(() => {
    setDiffContent(null);
    setSelectedFile(null);
  }, []);

  // Categorize files
  const stagedFiles = gitStatus?.staged?.map(file => ({ file, status: 'added' })) || [];
  const modifiedFiles = gitStatus?.modified?.map(file => ({ file, status: 'modified' })) || [];
  const untrackedFiles = gitStatus?.untracked?.map(file => ({ file, status: 'untracked' })) || [];
  const deletedFiles = gitStatus?.deleted?.map(file => ({ file, status: 'deleted' })) || [];

  const hasChanges = stagedFiles.length + modifiedFiles.length + untrackedFiles.length + deletedFiles.length > 0;

  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent className="h-[90vh] max-h-[90vh]">
        <DrawerHeader className="border-b flex items-center gap-2">
          {diffContent && (
            <Button variant="ghost" size="icon" onClick={handleBack}>
              <ChevronRight className="h-5 w-5 rotate-180" />
            </Button>
          )}
          <div className="flex-1 flex items-center gap-2">
            <GitBranch className="h-5 w-5" />
            <DrawerTitle className="truncate">
              {diffContent ? selectedFile : gitStatus?.current || 'Git'}
            </DrawerTitle>
            {gitStatus?.ahead !== undefined && gitStatus.ahead > 0 && (
              <span className="text-xs bg-primary/20 text-primary px-2 py-0.5 rounded-full">
                ↑{gitStatus.ahead}
              </span>
            )}
            {gitStatus?.behind !== undefined && gitStatus.behind > 0 && (
              <span className="text-xs bg-destructive/20 text-destructive px-2 py-0.5 rounded-full">
                ↓{gitStatus.behind}
              </span>
            )}
          </div>
          <Button variant="ghost" size="icon" onClick={loadStatus} disabled={isLoading}>
            <RefreshCw className={cn('h-5 w-5', isLoading && 'animate-spin')} />
          </Button>
          <Button variant="ghost" size="icon" onClick={() => onOpenChange(false)}>
            <X className="h-5 w-5" />
          </Button>
        </DrawerHeader>

        <div className="flex-1 overflow-auto">
          {!projectPath ? (
            <div className="flex items-center justify-center h-full text-muted-foreground">
              <p>Select a session to view git status</p>
            </div>
          ) : isLoading && !gitStatus ? (
            <div className="flex items-center justify-center h-full">
              <div className="h-8 w-8 border-2 border-primary border-t-transparent rounded-full animate-spin" />
            </div>
          ) : error ? (
            <div className="flex flex-col items-center justify-center h-full gap-4 text-destructive">
              <p>{error}</p>
              <Button variant="outline" onClick={loadStatus}>
                Retry
              </Button>
            </div>
          ) : selectedFile && !diffContent ? (
            <div className="flex items-center justify-center h-full">
              <div className="h-8 w-8 border-2 border-primary border-t-transparent rounded-full animate-spin" />
            </div>
          ) : diffContent ? (
            <div className="p-4">
              <pre className="text-xs font-mono overflow-x-auto whitespace-pre-wrap">
                {diffContent.split('\n').map((line, i) => {
                  let lineClass = '';
                  if (line.startsWith('+') && !line.startsWith('+++')) {
                    lineClass = 'text-green-500 bg-green-500/10';
                  } else if (line.startsWith('-') && !line.startsWith('---')) {
                    lineClass = 'text-red-500 bg-red-500/10';
                  } else if (line.startsWith('@@')) {
                    lineClass = 'text-blue-500';
                  } else if (line.startsWith('diff') || line.startsWith('index')) {
                    lineClass = 'text-muted-foreground';
                  }
                  return (
                    <div key={i} className={cn('px-2', lineClass)}>
                      {line || ' '}
                    </div>
                  );
                })}
              </pre>
            </div>
          ) : !hasChanges ? (
            <div className="flex flex-col items-center justify-center h-full text-muted-foreground gap-2">
              <GitCommit className="h-12 w-12" />
              <p>Working tree clean</p>
              <p className="text-xs">No changes to commit</p>
            </div>
          ) : (
            <div className="py-2">
              <FileSection
                title="Staged Changes"
                files={stagedFiles}
                onShowDiff={handleShowDiff}
              />
              <FileSection
                title="Modified"
                files={modifiedFiles}
                onShowDiff={handleShowDiff}
              />
              <FileSection
                title="Deleted"
                files={deletedFiles}
                onShowDiff={handleShowDiff}
              />
              <FileSection
                title="Untracked"
                files={untrackedFiles}
                onShowDiff={handleShowDiff}
                defaultExpanded={false}
              />
            </div>
          )}
        </div>
      </DrawerContent>
    </Drawer>
  );
}
