import { useLocation, useNavigate } from "react-router"

/** A cold start replaces the sole history entry; ordinary navigation keeps Back. */
export function useContentBack() {
  const location = useLocation()
  const navigate = useNavigate()
  return () => {
    const startupReturnPath: unknown = location.state?.startupReturnPath
    if (startupReturnPath === "/" || startupReturnPath === "/library") {
      navigate(startupReturnPath, { replace: true })
    } else navigate(-1)
  }
}
