/** Browser fixture uses the real sidebar with in-memory state; no app server or database. */
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { AICopilotSidebar, type CopilotPendingQuery } from '../../frontend/src/components/AICopilotSidebar';
import { buildInitialPlannerSearchFilters } from '../../shared/carrierCore';
import type { OperationalCopilotRefs } from '../../shared/operations';
import { operationalContextKey } from '../../shared/operationalPresentation';
import './copilotReadOnly.css';
function Fixture() {
  const planner = new URLSearchParams(location.search).has('planner');
  const first = '00000000-0ce0-4000-8000-000000000001', second = '00000000-0ce0-4000-8000-000000000002';
  const refs = (id: string): OperationalCopilotRefs => planner ? { searchId: id } : { shipmentId: id };
  const [context, setContext] = useState(refs(first));
  const [filters, setFilters] = useState(buildInitialPlannerSearchFilters);
  const [isOpen, setIsOpen] = useState(true);
  const [pendingQuery, setPendingQuery] = useState<CopilotPendingQuery | null>(null);
  return <div style={{ height: "100dvh", display: "flex", justifyContent: "flex-end" }}>
    <div style={{ position: 'fixed', left: 0, top: 0, zIndex: 100, display: 'grid', fontSize: 8, lineHeight: '10px' }}>
      <button onClick={() => setContext(c => refs((c.searchId || c.shipmentId) === first ? second : first))}>Switch record</button>
      <button onClick={() => { setContext(refs(first)); setPendingQuery({ text: 'Continue the first record', contextKey: operationalContextKey(refs(first)) }); }}>Return and ask</button>
      <button onClick={() => setFilters(f => ({ ...f, priority: f.priority === 'EARLIEST_ETA' ? 'SHORTEST_TRANSIT' : 'EARLIEST_ETA', maxBudgetPerContainerUsd: f.maxBudgetPerContainerUsd === 900 ? 950 : 900 }))}>Change display</button>
      <button onClick={() => setPendingQuery({ text: 'Queued for this record', contextKey: operationalContextKey(context) })}>Queue question</button>
      <button onClick={() => setIsOpen(v => !v)}>{isOpen ? 'Close chat' : 'Open chat'}</button>
      <output aria-label="Queued question">{pendingQuery ? 'queued' : 'none'}</output>
      <output aria-label="Planner display">{filters.priority}/{filters.maxBudgetPerContainerUsd}</output>
    </div>
    <AICopilotSidebar isOpen={isOpen} operationalContext={context} plannerPriority={planner ? filters.priority : undefined} filters={filters} schedules={[]} pendingQuery={pendingQuery} onPendingQueryHandled={() => setPendingQuery(null)} onClose={() => setIsOpen(false)} onActionSortSchedules={priority => setFilters(f => ({ ...f, priority }))} onActionHighlightSchedule={() => {}} onActionCompareSchedules={() => {}} onActionApplyBudgetFilter={budget => setFilters(f => ({ ...f, maxBudgetPerContainerUsd: budget }))} />
  </div>;
}
createRoot(document.getElementById('root')!).render(<Fixture />);
