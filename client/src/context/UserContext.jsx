import { createContext, useContext, useState, useEffect } from 'react';
import { API_BASE_URL } from '../config';
import { endStudentView, studentView, userStorage } from '../utils/studentView';

const UserContext = createContext(null);
export const useUser = () => useContext(UserContext);

export function UserProvider({ children }) {
  const [user, setUser] = useState(() => {
    const stored = userStorage().getItem('user');
    return stored ? JSON.parse(stored) : null;
  });

  const [loading, setLoading] = useState(true); // Optional, but useful

  useEffect(() => {
    const fetchUser = async () => {
      try {
        const res = await fetch(`${API_BASE_URL}/api/auth/whoami`, {
          credentials: 'include',
        });
        if (res.ok) {
          const data = await res.json();
          setUser(data);
        } else {
          // Logged out, or no longer this class's instructor.
          if (studentView()) {
            endStudentView();
            if (res.status === 403) {
              window.location.reload();
              return;
            }
          }
          setUser(null);
        }
      } catch (err) {
        console.error('Failed to fetch user:', err);
        setUser(null);
      } finally {
        setLoading(false);
      }
    };

    fetchUser();
  }, []);

  useEffect(() => {
    if (user) {
      userStorage().setItem('user', JSON.stringify(user));
    } else {
      userStorage().removeItem('user');
    }
  }, [user]);


  return (
    <UserContext.Provider value={{ user, setUser, loading }}>
      {children}
    </UserContext.Provider>
  );
}