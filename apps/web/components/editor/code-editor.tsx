'use client';

import { useEffect, useRef, useState, useCallback } from 'react';
import { EditorView, basicSetup } from 'codemirror';
import { EditorState } from '@codemirror/state';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { html } from '@codemirror/lang-html';
import { css } from '@codemirror/lang-css';
import { python } from '@codemirror/lang-python';
import { oneDark } from '@codemirror/theme-one-dark';
import { keymap } from '@codemirror/view';
import { Save } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

interface CodeEditorProps {
  content: string;
  filename: string;
  onChange?: (content: string) => void;
  onSave?: (content: string) => void;
  readOnly?: boolean;
  className?: string;
}

export function CodeEditor({
  content,
  filename,
  onChange,
  onSave,
  readOnly = false,
  className,
}: CodeEditorProps) {
  const editorRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const [hasChanges, setHasChanges] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [showSaved, setShowSaved] = useState(false);

  // Determine language extension based on filename
  const getLanguageExtension = useCallback(() => {
    const ext = filename.split('.').pop()?.toLowerCase();

    switch (ext) {
      case 'js':
      case 'mjs':
      case 'cjs':
        return javascript();
      case 'ts':
        return javascript({ typescript: true });
      case 'jsx':
        return javascript({ jsx: true });
      case 'tsx':
        return javascript({ jsx: true, typescript: true });
      case 'json':
        return json();
      case 'md':
      case 'markdown':
        return markdown();
      case 'html':
      case 'htm':
        return html();
      case 'css':
      case 'scss':
      case 'less':
        return css();
      case 'py':
      case 'python':
        return python();
      default:
        return [];
    }
  }, [filename]);

  // Handle save
  const handleSave = useCallback(async () => {
    if (!viewRef.current || !onSave) return;

    setIsSaving(true);
    try {
      const currentContent = viewRef.current.state.doc.toString();
      await onSave(currentContent);
      setHasChanges(false);
      // Show saved indicator briefly
      setShowSaved(true);
      setTimeout(() => setShowSaved(false), 2000);
    } finally {
      setIsSaving(false);
    }
  }, [onSave]);

  // Initialize editor
  useEffect(() => {
    if (!editorRef.current) return;

    // Clear any existing editor
    if (viewRef.current) {
      viewRef.current.destroy();
    }

    // Create custom keymap for save
    const saveKeymap = keymap.of([
      {
        key: 'Mod-s',
        run: () => {
          handleSave();
          return true;
        },
      },
    ]);

    // Create extensions
    const extensions = [
      basicSetup,
      oneDark,
      getLanguageExtension(),
      saveKeymap,
      EditorView.theme({
        '&': {
          fontSize: '14px',
          height: '100%',
        },
        '.cm-content': {
          fontFamily: 'ui-monospace, "SF Mono", "Cascadia Code", "Fira Code", Menlo, Monaco, monospace',
          padding: '8px 0',
        },
        '.cm-gutters': {
          backgroundColor: 'transparent',
          borderRight: '1px solid hsl(var(--border))',
          minWidth: '48px',
        },
        '.cm-activeLineGutter': {
          backgroundColor: 'hsl(var(--accent))',
        },
        '.cm-activeLine': {
          backgroundColor: 'hsl(var(--accent) / 0.3)',
        },
        '.cm-scroller': {
          overflow: 'auto',
        },
      }),
      EditorView.lineWrapping,
      EditorState.readOnly.of(readOnly),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          setHasChanges(true);
          onChange?.(update.state.doc.toString());
        }
      }),
    ];

    // Create editor state
    const state = EditorState.create({
      doc: content,
      extensions,
    });

    // Create editor view
    const view = new EditorView({
      state,
      parent: editorRef.current,
    });

    viewRef.current = view;

    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, [content, filename, readOnly, getLanguageExtension, onChange, handleSave]);

  // Update content when it changes externally
  useEffect(() => {
    if (viewRef.current) {
      const currentContent = viewRef.current.state.doc.toString();
      if (currentContent !== content) {
        viewRef.current.dispatch({
          changes: {
            from: 0,
            to: currentContent.length,
            insert: content,
          },
        });
        setHasChanges(false);
      }
    }
  }, [content]);

  return (
    <div className={cn('flex flex-col h-full', className)}>
      {/* Toolbar */}
      <div className="flex items-center justify-between px-3 py-2 border-b bg-muted/30">
        <div className="flex items-center gap-2 text-sm">
          <span className="font-medium truncate">{filename}</span>
          {hasChanges && (
            <span className="text-xs text-muted-foreground">(unsaved)</span>
          )}
          {showSaved && (
            <span className="text-xs text-green-600 dark:text-green-400">Saved!</span>
          )}
        </div>

        {onSave && !readOnly && (
          <Button
            variant="ghost"
            size="sm"
            onClick={handleSave}
            disabled={!hasChanges || isSaving}
            className="gap-1"
          >
            <Save className="h-4 w-4" />
            <span className="hidden sm:inline">
              {isSaving ? 'Saving...' : 'Save'}
            </span>
          </Button>
        )}
      </div>

      {/* Editor */}
      <div
        ref={editorRef}
        className="flex-1 overflow-hidden"
      />
    </div>
  );
}
