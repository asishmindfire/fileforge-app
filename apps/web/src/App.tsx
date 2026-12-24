import { JobsTable } from './components/JobsTable';
import { UploadPanel } from './components/UploadPanel';
import { ToastProvider } from './toasts';
import { useJobs } from './useJobs';

function Dashboard() {
  const { jobs, loading, error, refresh } = useJobs();
  const refreshNow = () => void refresh();

  return (
    <div className="page">
      <header className="page-header">
        <h1>FileForge</h1>
        <p className="muted">Upload images and PDFs. Images get a thumbnail, PDFs get their metadata read.</p>
      </header>
      <main className="layout">
        <UploadPanel onUploaded={refreshNow} />
        <JobsTable jobs={jobs} loading={loading} error={error} onChanged={refreshNow} />
      </main>
    </div>
  );
}

function App() {
  return (
    <ToastProvider>
      <Dashboard />
    </ToastProvider>
  );
}

export default App;
