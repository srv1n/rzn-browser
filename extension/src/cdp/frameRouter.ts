// CDP Frame Router - CRITICAL infrastructure for cross-origin iframe support
// Based on Sam's feedback: Target.setAutoAttach with flatten=true enables OOPIF support
import { assertCommandAllowed, attachDebugger, serverRendering } from './attach';
import { isExpectedCdpLifecycleError } from './errors';
import { getActiveBrowserTabId } from '../browserTabs';

export interface FrameInfo {
  frameId: string;
  sessionId?: string;
  parentFrameId?: string;
  url?: string;
  securityOrigin?: string;
  mimeType?: string;
}

export interface TargetInfo {
  targetId: string;
  type: string;
  title?: string;
  url?: string;
  attached?: boolean;
  canAccessOpener?: boolean;
  openerFrameId?: string;
  browserContextId?: string;
  openerId?: string;
}

interface FrameRoute {
  sessionId: string;
  targetId: string;
  parentSessionId?: string;
  frameInfo?: FrameInfo;
}

interface ExecutionContext {
  id: number;
  origin: string;
  name: string;
  uniqueId: string;
  auxData?: any;
}

interface SessionInfo { 
  sessionId: string; 
  targetId: string; 
  tabId: number;
  parentSessionId?: string; 
  type?: string; 
}

export interface FrameCommandTarget {
  tabId: number;
  sessionId?: string;
}

export function restrictedUrlError(detail: string): Error {
  const error = new Error(`RESTRICTED_URL: CDP cannot attach to ${detail}`);
  (error as any).code = 'RESTRICTED_URL';
  (error as any).retryable = false;
  return error;
}

function isRestrictedUrlError(error: unknown): boolean {
  return (error as any)?.code === 'RESTRICTED_URL';
}

export class FrameRouter {
  private routes = new Map<string, FrameRoute>(); // frameId -> route
  private targetSessions = new Map<string, string>(); // targetId -> sessionId
  // Context ids are only unique per CDP session, so key by tab + session + id.
  private contextMap = new Map<string, ExecutionContext>(); // `${tabId}:${sessionId}:${contextId}` -> context
  private attachedTabs = new Set<number>();
  private tabSessions = new Map<number, string>(); // tabId -> root sessionId
  private sessions = new Map<string, SessionInfo>(); // sessionId -> info
  private frameToSession = new Map<string, string>(); // frameId -> sessionId
  private attachPromises = new Map<number, Promise<void>>();
  // Network capture keeps the tab's debugger attachment for the whole workflow run;
  // a detach requested meanwhile waits until the last hold is released.
  private attachmentHolds = new Map<number, number>();
  private deferredDetach = new Set<number>();
  
  // Event listeners for cleanup
  private eventListeners = new Map<number, (source: any, method: string, params: any) => void>();
  private readonly debuggerDetachListener = (source: chrome.debugger.Debuggee, reason: string) => {
    if (source.tabId === undefined) return;
    this.markTabDetached(source.tabId, reason || 'debugger detached');
  };

  constructor() {
    if (typeof chrome !== 'undefined' && chrome.debugger?.onDetach) {
      chrome.debugger.onDetach.addListener(this.debuggerDetachListener);
    }
  }

  /**
   * Attach CDP to tab with OOPIF support
   * KEY: Target.setAutoAttach with flatten=true for cross-origin frames
   */
  async attachToTab(tabId: number): Promise<void> {
    if (this.attachedTabs.has(tabId)) {
      this.deferredDetach.delete(tabId);
      console.log(`[FrameRouter] Tab ${tabId} already attached`);
      return;
    }

    const pending = this.attachPromises.get(tabId);
    if (pending) return await pending;
    const attach = this.attachToTabOnce(tabId).finally(() => this.attachPromises.delete(tabId));
    this.attachPromises.set(tabId, attach);
    return await attach;
  }

  private async attachToTabOnce(tabId: number): Promise<void> {
    console.log(`[FrameRouter] Attaching to tab ${tabId}`);
    
    try {
      // Avoid attaching to internal / restricted pages (CDP attach will fail).
      // This commonly happens if the active tab is chrome://extensions or a newtab page.
      try {
        const tab = await chrome.tabs.get(tabId);
        const url = tab?.url || '';
        if (/^(chrome|edge|about|devtools|chrome-extension):\/\//.test(url)) {
          throw restrictedUrlError(url);
        }
      } catch (error) {
        if (isRestrictedUrlError(error)) throw error;
        // If tab lookup fails, we still attempt to attach; chrome.debugger will provide a clear error.
      }

      // Attach to debugger
      await attachDebugger(tabId);
      
      // Create root session tracking
      const rootSessionId = `root:${tabId}`;
      this.tabSessions.set(tabId, rootSessionId);
      this.sessions.set(rootSessionId, { 
        sessionId: rootSessionId, 
        targetId: `tab:${tabId}`,
        tabId,
      });
      
      // Set up event listener for this tab
      const eventListener = this.createEventListener(tabId);
      chrome.debugger.onEvent.addListener(eventListener);
      this.eventListeners.set(tabId, eventListener);
      
      // CRITICAL: Enable auto-attach with flatten=true for OOPIF support
      await this.sendCommand(tabId, 'Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
        filter: [{ type: 'iframe', exclude: false }],
      });
      
      // Enable required domains (Target.enable is optional in some protocol versions)
      try { await this.sendCommand(tabId, 'Page.enable', {}); } catch {}
      try { await this.sendCommand(tabId, 'Runtime.enable', {}); } catch {}
      
      this.attachedTabs.add(tabId);
      console.log(`[FrameRouter] Successfully attached to tab ${tabId}`);
      
    } catch (error: any) {
      if (isRestrictedUrlError(error)) throw error;
      const msg = (error && error.message) ? String(error.message) : String(error);
      // If another debugger is attached, do not loop/throw; mark as not attached and return
      if (msg.includes('Another debugger')) {
        // A held attachment is this extension's own (network capture): reuse it.
        if (this.isAttachmentHeld(tabId)) return await this.finishAttach(tabId);
        await chrome.debugger.detach({ tabId }).catch(() => {});
        try {
          await attachDebugger(tabId);
        } catch (retryError: any) {
          const conflict = new Error(`CDP_ATTACH_CONFLICT: ${retryError?.message || retryError}`);
          (conflict as any).code = 'CDP_ATTACH_CONFLICT';
          throw conflict;
        }
        return await this.finishAttach(tabId);
      }
      // Common non-fatal case: trying to attach to internal pages (chrome://, etc.)
      if (msg.includes('chrome://') || msg.includes('Cannot access a chrome://')) {
        throw restrictedUrlError(`tab ${tabId} (${msg})`);
      }
      // If protocol method not found (e.g., Target.enable), we already skipped it above
      if (msg.includes("wasn't found") || msg.includes('not found')) {
        console.warn(`[FrameRouter] CDP attach skipped for tab ${tabId}: ${msg}`);
        return;
      }
      if (isExpectedCdpLifecycleError(msg)) {
        console.warn(`[FrameRouter] CDP attach lost target for tab ${tabId}: ${msg}`);
        return;
      }
      console.error(`[FrameRouter] Failed to attach to tab ${tabId}:`, msg);
      throw error;
    }
  }

  private async finishAttach(tabId: number): Promise<void> {
    const rootSessionId = `root:${tabId}`;
    this.tabSessions.set(tabId, rootSessionId);
    this.sessions.set(rootSessionId, { sessionId: rootSessionId, targetId: `tab:${tabId}`, tabId });
    const eventListener = this.createEventListener(tabId);
    chrome.debugger.onEvent.addListener(eventListener);
    this.eventListeners.set(tabId, eventListener);
    await this.sendCommand(tabId, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: 'iframe', exclude: false }] });
    try { await this.sendCommand(tabId, 'Page.enable', {}); } catch {}
    try { await this.sendCommand(tabId, 'Runtime.enable', {}); } catch {}
    this.attachedTabs.add(tabId);
  }

  /**
   * Ensure CDP is attached for a specific frame
   */
  async ensureAttachedForFrame(frameId?: string): Promise<void> {
    const tabId = await getActiveBrowserTabId('frame attachment');
    await this.attachToTab(tabId);
    
    // If frameId is provided, ensure we have routing for it
    if (frameId && !this.frameToSession.has(frameId)) {
      // Frame mapping will be populated by CDP events
      console.log(`[FrameRouter] Frame ${frameId} not yet mapped, will be populated by events`);
    }
  }

  /**
   * Detach CDP from tab and clean up resources
   */
  async detachFromTab(tabId: number): Promise<void> {
    if (serverRendering(tabId)) return;
    if (this.isAttachmentHeld(tabId)) {
      this.deferredDetach.add(tabId);
      return;
    }
    console.log(`[FrameRouter] Detaching from tab ${tabId}`);

    try {
      // Clean up event listener
      const eventListener = this.eventListeners.get(tabId);
      if (eventListener) {
        chrome.debugger.onEvent.removeListener(eventListener);
        this.eventListeners.delete(tabId);
      }
      
      // Detach debugger
      await chrome.debugger.detach({ tabId });

    } catch (error: any) {
      const msg = (error && error.message) ? String(error.message) : String(error);
      const benign =
        msg.includes('Debugger is not attached') ||
        msg.includes('No tab with given id') ||
        msg.includes('Cannot access a chrome://') ||
        msg.includes('Detached while handling command');
      if (!benign) {
        console.error(`[FrameRouter] Error detaching from tab ${tabId}:`, error);
      }
    } finally {
      // Even if Chrome already dropped the debugger session, clear our local state so the
      // next attach starts cleanly and reload-time cleanup does not surface noisy errors.
      this.clearTabRoutes(tabId);
      this.attachedTabs.delete(tabId);
      this.tabSessions.delete(tabId);
    }
  }

  isAttachmentHeld(tabId: number): boolean {
    return (this.attachmentHolds.get(tabId) ?? 0) > 0;
  }

  /** Keep the tab's debugger attachment alive across detachFromTab calls. */
  holdAttachment(tabId: number): void {
    this.attachmentHolds.set(tabId, (this.attachmentHolds.get(tabId) ?? 0) + 1);
  }

  /**
   * Drop a hold. Runs a detach that was deferred while held; returns true when nobody
   * else still uses the attachment, so the holder may detach what it attached.
   */
  async releaseAttachment(tabId: number): Promise<boolean> {
    const remaining = (this.attachmentHolds.get(tabId) ?? 0) - 1;
    if (remaining > 0) {
      this.attachmentHolds.set(tabId, remaining);
      return false;
    }
    this.attachmentHolds.delete(tabId);
    if (this.deferredDetach.delete(tabId)) {
      await this.detachFromTab(tabId);
      return false;
    }
    return !this.attachedTabs.has(tabId);
  }

  markTabDetached(tabId: number, reason = 'detached'): void {
    console.warn(`[FrameRouter] Marking tab ${tabId} detached: ${reason}`);
    this.deferredDetach.delete(tabId);

    const eventListener = this.eventListeners.get(tabId);
    if (eventListener && typeof chrome !== 'undefined' && chrome.debugger?.onEvent) {
      try {
        chrome.debugger.onEvent.removeListener(eventListener);
      } catch {}
    }
    this.eventListeners.delete(tabId);
    this.clearTabRoutes(tabId);
    this.attachedTabs.delete(tabId);
    this.tabSessions.delete(tabId);
  }

  /**
   * Get sessionId for routing commands to specific frame
   * This is the core routing functionality
   */
  routeForFrame(frameId?: string): { sessionId?: string } {
    if (!frameId) return {};
    
    const sessionId = this.frameToSession.get(frameId);
    if (sessionId) {
      console.log(`[FrameRouter] Routing frameId ${frameId} -> sessionId ${sessionId}`);
      return { sessionId };
    }
    
    // Root and unknown frames are sent to the tab target without a session ID.
    console.warn(`[FrameRouter] No child route found for frameId: ${frameId}, using tab target`);
    return {};
  }

  /**
   * Get all frames with their routing information
   */
  async getFrameTree(tabId: number): Promise<FrameInfo[]> {
    if (!this.attachedTabs.has(tabId)) {
      throw new Error(`Tab ${tabId} not attached to CDP`);
    }

    try {
      const result = await this.sendCommand(tabId, 'Page.getFrameTree', {});
      const frames: FrameInfo[] = [];
      
      // Traverse frame tree and collect frame info
      const traverse = (node: any, parentFrameId?: string) => {
        const frame: FrameInfo = {
          frameId: node.frame.id,
          parentFrameId,
          url: node.frame.url,
          securityOrigin: node.frame.securityOrigin,
          mimeType: node.frame.mimeType,
          sessionId: this.routes.get(node.frame.id)?.sessionId
        };
        
        frames.push(frame);
        
        // Process child frames
        if (node.childFrames) {
          for (const child of node.childFrames) {
            traverse(child, node.frame.id);
          }
        }
      };
      
      traverse(result.frameTree);
      return frames;
      
    } catch (error) {
      console.error(`[FrameRouter] Failed to get frame tree for tab ${tabId}:`, error);
      throw error;
    }
  }

  /**
   * Check if tab is attached to CDP
   */
  isAttachedToTab(tabId: number): boolean {
    return this.attachedTabs.has(tabId);
  }

  /**
   * Get all attached tabs
   */
  getAttachedTabs(): number[] {
    return Array.from(this.attachedTabs);
  }

  /**
   * Get frame sessions for a specific tab (for AX slice iteration)
   */
  getFrameSessionsForTab(tabId: number): Array<{ frameId: string; target: FrameCommandTarget }> {
    const result: Array<{ frameId: string; target: FrameCommandTarget }> = [{ frameId: 'main', target: { tabId } }];
    
    // Add root session first
    // Add frame-specific sessions
    for (const [frameId, sessionId] of this.frameToSession.entries()) {
      const sessionInfo = this.sessions.get(sessionId);
      if (sessionInfo?.tabId === tabId) {
        result.push({ frameId, target: { tabId, sessionId } });
      }
    }
    
    // One child session can own several frames; the root has no session ID.
    const seen = new Set<string>();
    return result.filter(item => {
      const key = item.target.sessionId ?? 'root';
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
  }

  /**
   * Send CDP command with optional session routing
   */
  async sendCommand<T = any>(
    tabId: number,
    method: string,
    params: any = {},
    sessionId?: string,
    timeoutMs = 30_000,
  ): Promise<T> {
    const ready = assertCommandAllowed(tabId);
    if (ready) await ready;
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => { settled = true; reject(new Error(`CDP command timeout: ${method}`)); }, timeoutMs);
      chrome.debugger.sendCommand(
        { tabId, ...(sessionId ? { sessionId } : {}) },
        method,
        params,
        (result) => {
          const error = chrome.runtime.lastError;
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (error) {
            reject(new Error(`CDP command failed: ${error.message}`));
          } else {
            resolve(result as T);
          }
        }
      );
    });
  }

  /**
   * Create event listener for a specific tab
   */
  private createEventListener(tabId: number) {
    return (source: any, method: string, params: any) => {
      // Child debugger events identify their owner by sessionId, not necessarily tabId.
      if (source.tabId !== tabId && this.sessions.get(source.sessionId || '')?.tabId !== tabId) return;
      
      this.handleCDPEvent(tabId, source, method, params);
    };
  }

  /**
   * Handle CDP events to maintain frame routing
   */
  private handleCDPEvent(tabId: number, source: chrome.debugger.Debuggee, method: string, params: any): void {
    console.log(`[FrameRouter] Event: ${method}`, params);
    
    switch (method) {
      case 'Target.attachedToTarget':
        this.handleTargetAttached(params, tabId, source.sessionId);
        break;
        
      case 'Target.detachedFromTarget':
        this.handleTargetDetached(params);
        break;
        
      case 'Runtime.executionContextCreated':
        this.handleExecutionContextCreated(params, tabId, source.sessionId);
        break;
        
      case 'Runtime.executionContextDestroyed':
        this.handleExecutionContextDestroyed(params, tabId, (source as any).sessionId);
        break;
        
      case 'Page.frameAttached':
      case 'Page.frameNavigated':
        this.handleFrameEvent(params, tabId, source.sessionId);
        break;
        
      case 'Page.frameDetached':
        this.handleFrameDetached(params, source.sessionId);
        break;
    }
  }

  /**
   * Handle Target.attachedToTarget - critical for OOPIF routing
   */
  private handleTargetAttached(params: any, tabId: number, parentSessionId?: string): void {
    const { sessionId, targetInfo } = params;
    
    console.log(`[FrameRouter] Target attached: ${targetInfo.targetId} -> session ${sessionId}`);
    
    // Store session info
    this.sessions.set(sessionId, {
      sessionId,
      targetId: targetInfo.targetId,
      tabId,
      parentSessionId,
      type: targetInfo.type
    });
    
    // Map targetId to sessionId
    this.targetSessions.set(targetInfo.targetId, sessionId);
    
    if (targetInfo.type === 'iframe') {
      // targetId is not a Page.FrameId. The child Runtime event supplies the
      // actual frameId in auxData, and nested OOPIFs need recursive auto-attach.
      void Promise.all([
        this.sendCommand(tabId, 'Target.setAutoAttach', {
          autoAttach: true,
          waitForDebuggerOnStart: false,
          flatten: true,
          filter: [{ type: 'iframe', exclude: false }],
        }, sessionId),
        this.sendCommand(tabId, 'Runtime.enable', {}, sessionId),
        this.sendCommand(tabId, 'Page.enable', {}, sessionId),
      ]).catch(error => console.warn(`[FrameRouter] Failed to initialize child session ${sessionId}:`, error));
    }
  }
  
  /**
   * Handle Page.frameAttached and Page.frameNavigated
   */
  private handleFrameEvent(params: any, tabId: number, sessionId?: string): void {
    const frameId = params.frame?.id ?? params.frameId;
    if (!frameId) return;
    this.mapFrameToSession(frameId, tabId, sessionId, params.frame);
  }

  /**
   * Handle Target.detachedFromTarget
   */
  private handleTargetDetached(params: any): void {
    const { sessionId, targetId } = params;
    
    console.log(`[FrameRouter] Target detached: ${targetId || 'unknown'} (session ${sessionId})`);
    
    // Remove from target sessions
    if (targetId && this.targetSessions.get(targetId) === sessionId) {
      this.targetSessions.delete(targetId);
    }
    this.sessions.delete(sessionId);
    
    // Find and remove routes using this sessionId
    for (const [frameId, route] of this.routes.entries()) {
      if (route.sessionId === sessionId) {
        console.log(`[FrameRouter] Removing route for frame ${frameId}`);
        this.routes.delete(frameId);
        this.frameToSession.delete(frameId);
      }
    }
  }

  /**
   * Handle Runtime.executionContextCreated - maps contexts to frames
   */
  private handleExecutionContextCreated(params: any, tabId: number, sessionId?: string): void {
    const { context } = params;
    
    // Store execution context
    this.contextMap.set(this.contextKey(tabId, sessionId, context.id), context);
    
    // If this context has auxData with frameId, create the route
    if (context.auxData && context.auxData.frameId) {
      const frameId = context.auxData.frameId;
      this.mapFrameToSession(frameId, tabId, sessionId, {
        url: context.origin,
        securityOrigin: context.origin,
        targetId: context.auxData.targetId,
      });
    }
  }

  /**
   * Handle Runtime.executionContextDestroyed
   */
  private handleExecutionContextDestroyed(params: any, tabId: number, sessionId?: string): void {
    const { executionContextId } = params;
    this.contextMap.delete(this.contextKey(tabId, sessionId, executionContextId));
  }

  private contextKey(tabId: number, sessionId: string | undefined, contextId: number): string {
    return `${tabId}:${sessionId ?? ''}:${contextId}`;
  }

  /**
   * Handle Page.frameNavigated
   */
  private handleFrameNavigated(params: any): void {
    const { frame } = params;
    
    // Update frame info in existing route
    const route = this.routes.get(frame.id);
    if (route && route.frameInfo) {
      route.frameInfo.url = frame.url;
      route.frameInfo.securityOrigin = frame.securityOrigin;
      route.frameInfo.mimeType = frame.mimeType;
    }
  }

  /**
   * Handle Page.frameDetached
   */
  private handleFrameDetached(params: any, sourceSession?: string): void {
    const { frameId } = params;
    // During a process swap the new renderer can report its context before
    // the old renderer reports losing the frame. Only drop the old mapping.
    if (params.reason === 'swap' && this.frameToSession.get(frameId) !== sourceSession) return;
    
    console.log(`[FrameRouter] Frame detached: ${frameId}`);
    this.routes.delete(frameId);
    this.frameToSession.delete(frameId);
  }

  private mapFrameToSession(frameId: string, tabId: number, sessionId?: string, frame: any = {}): void {
    if (!sessionId) {
      this.routes.delete(frameId);
      this.frameToSession.delete(frameId);
      return;
    }
    if (!this.sessions.has(sessionId)) {
      this.sessions.set(sessionId, { sessionId, targetId: frame.targetId || `frame:${frameId}`, tabId });
    }
    console.log(`[FrameRouter] Mapping frame ${frameId} -> session ${sessionId}`);
    this.frameToSession.set(frameId, sessionId);
    this.routes.set(frameId, {
      sessionId,
      targetId: frame.targetId || `frame:${frameId}`,
      frameInfo: { frameId, url: frame.url, securityOrigin: frame.securityOrigin },
    });
  }

  /**
   * Clear all routes for a tab (cleanup helper)
   */
  private clearTabRoutes(tabId: number): void {
    // Clear frame mappings for this tab
    const rootSession = this.tabSessions.get(tabId);
    if (rootSession) {
      this.sessions.delete(rootSession);
    }
    
    // Remove frame mappings that belong to this tab's sessions
    const tabSessions = new Set([rootSession]);
    for (const [sessionId, info] of this.sessions.entries()) {
      if (info.tabId === tabId) {
        tabSessions.add(sessionId);
        this.sessions.delete(sessionId);
      }
    }
    
    // Clean up frame-to-session mappings
    for (const [frameId, sessionId] of this.frameToSession.entries()) {
      if (tabSessions.has(sessionId)) {
        this.frameToSession.delete(frameId);
        this.routes.delete(frameId);
      }
    }
    
    // Clean up other maps
    for (const [targetId, sessionId] of this.targetSessions.entries()) {
      if (tabSessions.has(sessionId)) {
        this.targetSessions.delete(targetId);
      }
    }
    
    const tabPrefix = `${tabId}:`;
    for (const key of Array.from(this.contextMap.keys())) {
      if (key.startsWith(tabPrefix)) {
        this.contextMap.delete(key);
      }
    }
  }
}

// Singleton instance
export const frameRouter = new FrameRouter();
