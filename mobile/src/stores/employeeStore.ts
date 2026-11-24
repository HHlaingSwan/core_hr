import { create } from "zustand";
import { EmployeeDto, employeesApi } from "../api/employeesApi";
import { TeamMemberPresence } from "../types/home";

interface EmployeeState {
  employees: EmployeeDto[];
  teamRoster: TeamMemberPresence[];
  isLoading: boolean;
  error: string | null;
  searchQuery: string;

  setSearchQuery: (query: string) => void;
  fetchDirectory: (search?: string) => Promise<void>;
}

function mapEmployeeToPresence(emp: EmployeeDto): TeamMemberPresence {
  return {
    id: emp.id,
    name: emp.name,
    role: emp.designation || (emp.role === "manager" ? "Engineering Lead" : "Senior Software Engineer"),
    department: emp.departmentName || "Product Engineering",
    avatarUrl: emp.avatarUrl,
    status: "arrived",
    arrivalTime: "08:55 AM",
    shiftSchedule: "09:00 AM - 06:00 PM",
    phone: emp.phone,
    email: emp.email,
    address: "Silicon Tower, Bahan, Yangon",
    gender: "Other",
  };
}

export const useEmployeeStore = create<EmployeeState>((set, get) => ({
  employees: [],
  teamRoster: [],
  isLoading: false,
  error: null,
  searchQuery: "",

  setSearchQuery: (query: string) => {
    set({ searchQuery: query });
  },

  fetchDirectory: async (search?: string) => {
    try {
      set({ isLoading: true, error: null });
      const q = typeof search === "string" ? search : get().searchQuery;
      const res = await employeesApi.getDirectory({
        search: q ? q.trim() : undefined,
      });

      if (res && Array.isArray(res.employees)) {
        const roster = res.employees.map(mapEmployeeToPresence);
        set({
          employees: res.employees,
          teamRoster: roster,
          isLoading: false,
        });
      } else {
        set({ isLoading: false });
      }
    } catch (err: any) {
      set({
        isLoading: false,
        error: err?.message || "Failed to load employee directory",
      });
    }
  },
}));
