import { ArrowDown, ArrowRight, Ban, CheckCircle2, Clock3, Mail, RefreshCw, Server } from 'lucide-react';
import { useText } from '../locales';

export function MailPlanesDiagram() {
  const docs = useText().apiDocs;
  return (
    <div className="api-docs-plane-diagram" role="img" aria-label={docs.diagramsPlanesAria}>
      <div className="api-docs-plane-card">
        <div className="api-docs-plane-card-head">
          <Server size={16} />
          <strong>{docs.diagramsFirstParty}</strong>
        </div>
        <ul>
          <li>{docs.diagramsFirstPartyMx}</li>
          <li>{docs.diagramsFirstPartyRemoteNull}</li>
          <li>{docs.diagramsFirstPartyAuth}</li>
          <li>{docs.diagramsFirstPartyRead}</li>
        </ul>
      </div>
      <div className="api-docs-plane-divider" aria-hidden="true">
        <Ban size={16} />
        <span>{docs.diagramsDoNotMix}</span>
      </div>
      <div className="api-docs-plane-card">
        <div className="api-docs-plane-card-head">
          <Mail size={16} />
          <strong>{docs.diagramsRemote}</strong>
        </div>
        <ul>
          <li>{docs.diagramsRemotePull}</li>
          <li>{docs.diagramsRemoteId}</li>
          <li>{docs.diagramsRemoteManage}</li>
          <li>{docs.diagramsRemoteFetch}</li>
        </ul>
      </div>
    </div>
  );
}

export function VerificationPollingDiagram() {
  const docs = useText().apiDocs;
  const steps = [
    { title: docs.diagramsPollGenerate, desc: docs.diagramsPollGenerateDesc },
    { title: docs.diagramsPollNext, desc: docs.diagramsPollNextDesc },
    { title: docs.diagramsPollFalse, desc: docs.diagramsPollFalseDesc, loop: true },
    { title: docs.diagramsPollTrue, desc: docs.diagramsPollTrueDesc, done: true }
  ];

  return (
    <div className="api-docs-timeline" role="img" aria-label={docs.diagramsPollAria}>
      {steps.map((step, index) => (
        <div key={step.title} className={`api-docs-timeline-step ${step.done ? 'done' : ''} ${step.loop ? 'loop' : ''}`}>
          <div className="api-docs-timeline-marker">
            {step.done ? <CheckCircle2 size={14} /> : step.loop ? <RefreshCw size={14} /> : <span>{index + 1}</span>}
          </div>
          <div className="api-docs-timeline-body">
            <strong>{step.title}</strong>
            <p>{step.desc}</p>
          </div>
        </div>
      ))}
      <div className="api-docs-timeline-note">
        <Clock3 size={14} />
        {docs.diagramsPollNote}
      </div>
    </div>
  );
}

export function PrivateDomainFlowDiagram() {
  const docs = useText().apiDocs;
  const steps = [
    docs.diagramsDomainAdd,
    docs.diagramsDomainMx,
    docs.diagramsDomainVerify,
    docs.diagramsDomainReady,
    docs.diagramsDomainGenerate
  ];

  return (
    <div className="api-docs-flow-row" role="img" aria-label={docs.diagramsDomainAria}>
      {steps.map((step, index) => (
        <div key={step} className="api-docs-flow-step-wrap">
          <div className="api-docs-flow-step">
            <span className="api-docs-flow-index">{index + 1}</span>
            <span>{step}</span>
          </div>
          {index < steps.length - 1 && (
            <>
              <ArrowRight className="api-docs-flow-arrow api-docs-flow-arrow-h" size={16} aria-hidden="true" />
              <ArrowDown className="api-docs-flow-arrow api-docs-flow-arrow-v" size={16} aria-hidden="true" />
            </>
          )}
        </div>
      ))}
    </div>
  );
}
