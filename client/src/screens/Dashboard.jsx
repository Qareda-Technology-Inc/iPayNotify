import { Routes, Route, Navigate } from 'react-router-dom';
import { AdminShell } from '../layout/AdminShell.jsx';
import { DashboardHome } from '../pages/DashboardHome.jsx';
import { AnalyticsPage } from '../pages/AnalyticsPage.jsx';
import { PaymentsPage } from '../pages/PaymentsPage.jsx';
import { WalletPage } from '../pages/WalletPage.jsx';
import { SuperAdminWithdrawalsPage } from '../pages/SuperAdminWithdrawalsPage.jsx';
import { SuperAdminSubscriptionsPage } from '../pages/SuperAdminSubscriptionsPage.jsx';
import { PackagesPage } from '../pages/PackagesPage.jsx';
import { TicketsPage } from '../pages/TicketsPage.jsx';
import { TemplatesPage } from '../pages/TemplatesPage.jsx';
import { PppoePanel } from '../components/PppoePanel.jsx';
import { RemoteAccessPanel } from '../components/RemoteAccessPanel.jsx';
import { MessagesPage } from '../pages/MessagesPage.jsx';
import { RoutersPanel } from '../components/RoutersPanel.jsx';
import { CustomersPage } from '../pages/CustomersPage.jsx';
import { ActiveUsersPage } from '../pages/ActiveUsersPage.jsx';
import { SuperAdminOrganizationsPage } from '../pages/SuperAdminOrganizationsPage.jsx';
import { SuperAdminOrgAdminsPage } from '../pages/SuperAdminOrgAdminsPage.jsx';
import { SuperAdminEmailTemplatesPage } from '../pages/SuperAdminEmailTemplatesPage.jsx';
import { WireGuardRoutersPage } from '../pages/WireGuardRoutersPage.jsx';
import { OrganizationSettingsPage } from '../pages/OrganizationSettingsPage.jsx';
import { OrgBillingPage } from '../pages/OrgBillingPage.jsx';
import { AccountPage } from '../pages/AccountPage.jsx';
import { SuperAdminGate } from '../components/SuperAdminGate.jsx';
import { RoleGate } from '../components/RoleGate.jsx';
import { TicketSellersPage } from '../pages/tickets/TicketSellersPage.jsx';
import { TicketIssuePage } from '../pages/tickets/TicketIssuePage.jsx';
import { TicketCollectionsPage } from '../pages/tickets/TicketCollectionsPage.jsx';
import { TicketReportPage } from '../pages/tickets/TicketReportPage.jsx';
import { MessageProvider } from '../messages/MessageProvider.jsx';

export function Dashboard({ onSignOut }) {
  return (
    <MessageProvider>
      <Routes>
        <Route path="/" element={<AdminShell onSignOut={onSignOut} />}>
        <Route
          index
          element={
            <RoleGate allow={['super_admin', 'org_admin', 'org_staff', 'ticket_manager']}>
              <DashboardHome />
            </RoleGate>
          }
        />
        <Route
          path="analytics"
          element={
            <RoleGate allow={['super_admin', 'org_admin']}>
              <AnalyticsPage />
            </RoleGate>
          }
        />
        <Route
          path="org/settings"
          element={
            <RoleGate allow={['super_admin', 'org_admin', 'org_staff', 'ticket_manager']}>
              <OrganizationSettingsPage />
            </RoleGate>
          }
        />
        <Route
          path="org/billing"
          element={
            <RoleGate allow={['super_admin', 'org_admin', 'org_staff', 'ticket_manager']}>
              <OrgBillingPage />
            </RoleGate>
          }
        />
        <Route
          path="account"
          element={
            <RoleGate allow={['super_admin', 'org_admin', 'org_staff', 'ticket_manager']}>
              <AccountPage />
            </RoleGate>
          }
        />
        <Route
          path="users/customers"
          element={
            <RoleGate allow={['super_admin', 'org_admin', 'org_staff', 'ticket_manager']}>
              <CustomersPage />
            </RoleGate>
          }
        />
        <Route
          path="users/active"
          element={
            <RoleGate allow={['super_admin', 'org_admin', 'org_staff', 'ticket_manager']}>
              <ActiveUsersPage />
            </RoleGate>
          }
        />
        <Route
          path="tickets/sellers"
          element={
            <RoleGate
              allow={['super_admin', 'org_admin', 'ticket_manager', 'org_staff']}
              module="tickets"
            >
              <TicketSellersPage />
            </RoleGate>
          }
        />
        <Route path="tickets/sites" element={<Navigate to="/tickets/sellers" replace />} />
        <Route path="tickets/types" element={<Navigate to="/tickets/issue" replace />} />
        <Route
          path="tickets/issue"
          element={
            <RoleGate
              allow={['super_admin', 'org_admin', 'ticket_manager', 'org_staff']}
              module="tickets"
            >
              <TicketIssuePage />
            </RoleGate>
          }
        />
        <Route
          path="tickets/collections"
          element={
            <RoleGate
              allow={['super_admin', 'org_admin', 'ticket_manager', 'org_staff']}
              module="tickets"
            >
              <TicketCollectionsPage />
            </RoleGate>
          }
        />
        <Route path="tickets/sales" element={<Navigate to="/tickets/report?view=sales" replace />} />
        <Route
          path="tickets/report"
          element={
            <RoleGate
              allow={['super_admin', 'org_admin', 'ticket_manager', 'org_staff']}
              module="tickets"
            >
              <TicketReportPage />
            </RoleGate>
          }
        />
        <Route path="tickets/reports" element={<Navigate to="/tickets/report" replace />} />
        <Route
          path="finance/packages"
          element={
            <RoleGate allow={['super_admin', 'org_admin', 'org_staff', 'ticket_manager']}>
              <PackagesPage />
            </RoleGate>
          }
        />
        <Route
          path="hotspot"
          element={
            <RoleGate allow={['super_admin', 'org_admin', 'org_staff', 'ticket_manager']}>
              <TicketsPage />
            </RoleGate>
          }
        />
        <Route
          path="hotspot/portal"
          element={
            <RoleGate allow={['super_admin', 'org_admin', 'org_staff', 'ticket_manager']}>
              <TemplatesPage />
            </RoleGate>
          }
        />
        <Route
          path="finance/pppoe"
          element={
            <RoleGate allow={['super_admin', 'org_admin', 'org_staff', 'ticket_manager']}>
              <PppoePanel />
            </RoleGate>
          }
        />
        <Route
          path="users/remote-access"
          element={
            <RoleGate
              allow={['super_admin', 'org_admin', 'org_staff', 'ticket_manager']}
              module="remoteAccess"
            >
              <RemoteAccessPanel />
            </RoleGate>
          }
        />
        <Route
          path="finance/payments"
          element={
            <RoleGate allow={['super_admin', 'org_admin', 'org_staff', 'ticket_manager']}>
              <PaymentsPage />
            </RoleGate>
          }
        />
        <Route
          path="finance/wallet"
          element={
            <RoleGate allow={['super_admin', 'org_admin', 'org_staff', 'ticket_manager']}>
              <WalletPage />
            </RoleGate>
          }
        />
        <Route
          path="finance/messages"
          element={
            <RoleGate allow={['super_admin', 'org_admin', 'org_staff', 'ticket_manager']}>
              <MessagesPage />
            </RoleGate>
          }
        />
        <Route
          path="devices/routers"
          element={
            <RoleGate allow={['super_admin', 'org_admin', 'org_staff', 'ticket_manager']}>
              <RoutersPanel />
            </RoleGate>
          }
        />
        <Route path="devices/mikrotik" element={<Navigate to="/devices/routers" replace />} />
        <Route
          path="devices/wireguard"
          element={
            <SuperAdminGate>
              <WireGuardRoutersPage mode="vpn" />
            </SuperAdminGate>
          }
        />
        <Route
          path="super/wireguard"
          element={
            <SuperAdminGate>
              <WireGuardRoutersPage mode="routers" />
            </SuperAdminGate>
          }
        />
        <Route
          path="super/organizations"
          element={
            <SuperAdminGate>
              <SuperAdminOrganizationsPage />
            </SuperAdminGate>
          }
        />
        <Route
          path="super/organizations/:orgId/admins"
          element={
            <SuperAdminGate>
              <SuperAdminOrgAdminsPage />
            </SuperAdminGate>
          }
        />
        <Route
          path="super/email-templates"
          element={
            <SuperAdminGate>
              <SuperAdminEmailTemplatesPage />
            </SuperAdminGate>
          }
        />
        <Route
          path="super/withdrawals"
          element={
            <SuperAdminGate>
              <SuperAdminWithdrawalsPage />
            </SuperAdminGate>
          }
        />
        <Route
          path="super/subscriptions"
          element={
            <SuperAdminGate>
              <SuperAdminSubscriptionsPage />
            </SuperAdminGate>
          }
        />
        </Route>
      </Routes>
    </MessageProvider>
  );
}
