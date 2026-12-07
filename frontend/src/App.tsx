import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import { AppShell } from "./components/Layout";
import { AlertsFeedback } from "./pages/AlertsFeedback";
import { DataPreprocessing } from "./pages/DataPreprocessing";
import { ForecastValidation } from "./pages/ForecastValidation";
import { OverviewDashboard } from "./pages/OverviewDashboard";
import { ZTransformWorkbench } from "./pages/ZTransformWorkbench";

export default function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route element={<AppShell />}>
          <Route index element={<OverviewDashboard />} />
          <Route path="data" element={<DataPreprocessing />} />
          <Route path="workbench" element={<ZTransformWorkbench />} />
          <Route path="forecast" element={<ForecastValidation />} />
          <Route path="alerts" element={<AlertsFeedback />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </BrowserRouter>
  );
}
