'use client';

import { useState, useCallback } from 'react';
import { ChevronRight, ChevronDown, File, Folder, FolderOpen } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { FileEntry } from '@claude-code-mobile/shared';

interface FileTreeProps {
  files: FileEntry[];
  selectedPath?: string;
  onSelect: (file: FileEntry) => void;
  onExpand: (path: string) => Promise<FileEntry[]>;
  className?: string;
}

export function FileTree({
  files,
  selectedPath,
  onSelect,
  onExpand,
  className,
}: FileTreeProps) {
  return (
    <div className={cn('overflow-auto', className)}>
      {files.length === 0 ? (
        <div className="p-4 text-center text-muted-foreground text-sm">
          No files found
        </div>
      ) : (
        <ul className="py-2">
          {files.map((file) => (
            <FileTreeItem
              key={file.path}
              file={file}
              selectedPath={selectedPath}
              onSelect={onSelect}
              onExpand={onExpand}
              depth={0}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

interface FileTreeItemProps {
  file: FileEntry;
  selectedPath?: string;
  onSelect: (file: FileEntry) => void;
  onExpand: (path: string) => Promise<FileEntry[]>;
  depth: number;
}

function FileTreeItem({
  file,
  selectedPath,
  onSelect,
  onExpand,
  depth,
}: FileTreeItemProps) {
  const [isExpanded, setIsExpanded] = useState(false);
  const [children, setChildren] = useState<FileEntry[]>([]);
  const [isLoading, setIsLoading] = useState(false);

  const isDirectory = file.type === 'directory';
  const isSelected = selectedPath === file.path;

  const handleClick = useCallback(async () => {
    if (isDirectory) {
      if (!isExpanded && children.length === 0) {
        setIsLoading(true);
        try {
          const loadedChildren = await onExpand(file.path);
          setChildren(loadedChildren);
        } catch (error) {
          console.error('Failed to load directory:', error);
        } finally {
          setIsLoading(false);
        }
      }
      setIsExpanded(!isExpanded);
    } else {
      onSelect(file);
    }
  }, [isDirectory, isExpanded, children.length, file, onExpand, onSelect]);

  const getFileIcon = () => {
    if (isDirectory) {
      return isExpanded ? (
        <FolderOpen className="h-4 w-4 text-yellow-500" />
      ) : (
        <Folder className="h-4 w-4 text-yellow-500" />
      );
    }

    // Color-code by file extension
    const ext = file.name.split('.').pop()?.toLowerCase();
    const iconColors: Record<string, string> = {
      ts: 'text-blue-500',
      tsx: 'text-blue-500',
      js: 'text-yellow-400',
      jsx: 'text-yellow-400',
      json: 'text-yellow-600',
      md: 'text-gray-400',
      css: 'text-pink-500',
      html: 'text-orange-500',
      py: 'text-green-500',
      rs: 'text-orange-600',
      go: 'text-cyan-500',
    };

    return <File className={cn('h-4 w-4', iconColors[ext || ''] || 'text-gray-400')} />;
  };

  return (
    <li>
      <button
        onClick={handleClick}
        className={cn(
          'flex items-center gap-1 w-full px-2 py-1.5 text-left text-sm',
          'hover:bg-accent rounded-md transition-colors',
          'focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-1',
          isSelected && 'bg-accent text-accent-foreground',
        )}
        style={{ paddingLeft: `${depth * 12 + 8}px` }}
      >
        {/* Expand/collapse chevron for directories */}
        <span className="w-4 flex-shrink-0">
          {isDirectory && (
            isLoading ? (
              <span className="inline-block w-3 h-3 border-2 border-muted-foreground border-t-transparent rounded-full animate-spin" />
            ) : isExpanded ? (
              <ChevronDown className="h-4 w-4" />
            ) : (
              <ChevronRight className="h-4 w-4" />
            )
          )}
        </span>

        {/* File/folder icon */}
        {getFileIcon()}

        {/* Name */}
        <span className="truncate flex-1">{file.name}</span>

        {/* Size for files */}
        {!isDirectory && file.size !== undefined && (
          <span className="text-xs text-muted-foreground">
            {formatFileSize(file.size)}
          </span>
        )}
      </button>

      {/* Children */}
      {isDirectory && isExpanded && children.length > 0 && (
        <ul>
          {children.map((child) => (
            <FileTreeItem
              key={child.path}
              file={child}
              selectedPath={selectedPath}
              onSelect={onSelect}
              onExpand={onExpand}
              depth={depth + 1}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
