'use client';

import { useState, useCallback } from 'react';
import { FolderOpen, X, ChevronLeft } from 'lucide-react';
import {
  Drawer,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui/drawer';
import { Button } from '@/components/ui/button';
import { FileTree } from '@/components/editor/file-tree';
import { CodeEditor } from '@/components/editor/code-editor';
import type { FileEntry } from '@claude-code-mobile/shared';

interface FileBrowserDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectPath: string | null;
  onListFiles: (path: string) => Promise<FileEntry[]>;
  onReadFile: (path: string) => Promise<string>;
  onWriteFile: (path: string, content: string) => Promise<void>;
}

export function FileBrowserDrawer({
  open,
  onOpenChange,
  projectPath,
  onListFiles,
  onReadFile,
  onWriteFile,
}: FileBrowserDrawerProps) {
  const [files, setFiles] = useState<FileEntry[]>([]);
  const [selectedFile, setSelectedFile] = useState<FileEntry | null>(null);
  const [fileContent, setFileContent] = useState<string>('');
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Load root files when drawer opens
  const loadRootFiles = useCallback(async () => {
    if (!projectPath) return;

    setIsLoading(true);
    setError(null);
    try {
      const rootFiles = await onListFiles(projectPath);
      setFiles(rootFiles);
    } catch (e) {
      setError('Failed to load files');
      console.error('Failed to load files:', e);
    } finally {
      setIsLoading(false);
    }
  }, [projectPath, onListFiles]);

  // Load files when drawer opens (always refresh to catch changes)
  const handleOpenChange = useCallback((newOpen: boolean) => {
    onOpenChange(newOpen);
    if (newOpen && projectPath) {
      // Always reload files when drawer opens to catch any changes
      loadRootFiles();
      // Clear any previous error
      setError(null);
    }
    if (!newOpen) {
      setSelectedFile(null);
      setFileContent('');
    }
  }, [onOpenChange, projectPath, loadRootFiles]);

  // Handle directory expansion
  const handleExpand = useCallback(async (path: string): Promise<FileEntry[]> => {
    try {
      return await onListFiles(path);
    } catch (e) {
      console.error('Failed to expand directory:', e);
      return [];
    }
  }, [onListFiles]);

  // Handle file selection
  const handleFileSelect = useCallback(async (file: FileEntry) => {
    if (file.type === 'directory') return;

    setIsLoading(true);
    setError(null);
    try {
      const content = await onReadFile(file.path);
      setSelectedFile(file);
      setFileContent(content);
    } catch (e) {
      setError('Failed to read file');
      console.error('Failed to read file:', e);
    } finally {
      setIsLoading(false);
    }
  }, [onReadFile]);

  // Handle file save
  const handleSave = useCallback(async (content: string) => {
    if (!selectedFile) return;

    try {
      await onWriteFile(selectedFile.path, content);
      setFileContent(content);
    } catch (e) {
      setError('Failed to save file');
      console.error('Failed to save file:', e);
      throw e;
    }
  }, [selectedFile, onWriteFile]);

  // Go back to file list
  const handleBack = useCallback(() => {
    setSelectedFile(null);
    setFileContent('');
  }, []);

  return (
    <Drawer open={open} onOpenChange={handleOpenChange}>
      <DrawerContent className="h-[90vh] max-h-[90vh]">
        <DrawerHeader className="border-b flex items-center gap-2">
          {selectedFile && (
            <Button variant="ghost" size="icon" onClick={handleBack}>
              <ChevronLeft className="h-5 w-5" />
            </Button>
          )}
          <div className="flex-1 flex items-center gap-2">
            <FolderOpen className="h-5 w-5" />
            <DrawerTitle className="truncate">
              {selectedFile ? selectedFile.name : 'Files'}
            </DrawerTitle>
          </div>
          <Button variant="ghost" size="icon" onClick={() => onOpenChange(false)}>
            <X className="h-5 w-5" />
          </Button>
        </DrawerHeader>

        <div className="flex-1 overflow-hidden">
          {!projectPath ? (
            <div className="flex items-center justify-center h-full text-muted-foreground">
              <p>Select a session to browse files</p>
            </div>
          ) : isLoading && !selectedFile ? (
            <div className="flex items-center justify-center h-full">
              <div className="h-8 w-8 border-2 border-primary border-t-transparent rounded-full animate-spin" />
            </div>
          ) : error ? (
            <div className="flex flex-col items-center justify-center h-full gap-4 text-destructive">
              <p>{error}</p>
              <Button variant="outline" onClick={loadRootFiles}>
                Retry
              </Button>
            </div>
          ) : selectedFile ? (
            <CodeEditor
              content={fileContent}
              filename={selectedFile.name}
              onSave={handleSave}
              className="h-full"
            />
          ) : (
            <FileTree
              files={files}
              onSelect={handleFileSelect}
              onExpand={handleExpand}
              className="h-full"
            />
          )}
        </div>
      </DrawerContent>
    </Drawer>
  );
}
